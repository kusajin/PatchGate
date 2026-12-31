'use strict';
// findings 输入契约（ROADMAP 近期项 3）：
// 生产 PR 的 findings 来源可以是 SARIF 2.1.0（Semgrep 等）或外部扫描器原生输出
// （semgrep / gitleaks / trivy / osv）。本模块统一校验、归一化并产出 patchgate 可消费的
// targets manifest，避免「无发现 = 通过」的假绿与明文密钥泄漏。
const fs = require('fs');
const path = require('path');
const { normalizeOutput } = require('./scanner-presets');
const { dedupe, normUri, parseTargetsFromManifest } = require('./targets');

const FORMATS = ['auto', 'sarif', 'semgrep', 'gitleaks', 'trivy', 'osv', 'manifest'];
const SEV_RANK = { LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 3 };

function detectFormat(obj) {
  if (Array.isArray(obj)) {
    const first = obj.find(Boolean) || {};
    if (typeof first === 'string' || (first.id && first.ruleId) || (first.RuleID && first.File)) return 'gitleaks';
    return 'manifest';
  }
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj.runs)) return 'sarif';
  if (Array.isArray(obj.Results)) return 'trivy';
  if (Array.isArray(obj.targets) || Array.isArray(obj.items) || Array.isArray(obj.bundles)) return 'manifest';
  if (Array.isArray(obj.results)) {
    const first = obj.results.find(Boolean) || {};
    if (Array.isArray(first.packages)) return 'osv';
    return 'semgrep';
  }
  return null;
}

function parseManifest(obj) {
  const targets = parseTargetsFromManifest(obj);
  return targets.map(t => ({
    ruleId: t.ruleId, file: t.file, line: t.line || 0,
    severity: String(t.severity || 'HIGH').toUpperCase(),
    blocking: t.blocking !== false,
    disposition: t.blocking === false ? 'INFO' : 'BLOCKING',
    source: 'manifest',
  }));
}

function readJson(file) {
  if (!file) throw new Error('缺少 findings 文件路径');
  if (!fs.existsSync(file)) throw new Error('findings 文件不存在: ' + file);
  const text = fs.readFileSync(file, 'utf8');
  try { return JSON.parse(text); } catch (e) { throw new Error('findings 不是合法 JSON: ' + e.message); }
}

function unsafePath(file) {
  const f = String(file || '').replace(/\\/g, '/');
  if (!f || /^[A-Za-z]:\//.test(f) || f.startsWith('/')) return true;
  return f.split('/').some(seg => seg === '..');
}

function inspectFindings(file, opts) {
  const o = opts || {};
  const wanted = o.format || 'auto';
  if (!FORMATS.includes(wanted)) return { ok: false, issues: ['未知 findings 格式: ' + wanted] };
  let obj;
  try { obj = readJson(file); } catch (e) { return { ok: false, issues: [e.message] }; }
  const format = wanted === 'auto' ? detectFormat(obj) : wanted;
  if (!format || format === 'auto') return { ok: false, issues: ['无法识别 findings 格式（支持 sarif/semgrep/gitleaks/trivy/osv）'] };

  let raw;
  try { raw = format === 'manifest' ? parseManifest(obj) : normalizeOutput(format, obj); }
  catch (e) { return { ok: false, issues: ['解析 findings 失败: ' + e.message] }; }
  if (!Array.isArray(raw)) return { ok: false, issues: ['findings 归一化结果不是数组'] };

  const issues = [];
  const warnings = [];
  const clean = [];
  for (const f of raw) {
    const ruleId = String(f.ruleId || '').trim();
    const filePath = String(f.file || '').trim();
    if (!ruleId || !filePath) { issues.push('存在缺少 ruleId 或 file 的 finding'); continue; }
    if (unsafePath(filePath)) { issues.push('非法文件路径（绝对路径或 .. 越界）: ' + filePath); continue; }
    clean.push(Object.assign({}, f, {
      ruleId, file: normUri(filePath), line: Number(f.line) || 0,
      severity: String(f.severity || 'LOW').toUpperCase(), blocking: f.blocking === true,
      source: f.source || format,
    }));
  }
  if (!clean.length && !issues.length) issues.push('findings 中没有可用条目（拒绝按空发现放行）');

  const minRank = SEV_RANK[String(o.minSeverity || 'LOW').toUpperCase()];
  if (minRank == null) return { ok: false, issues: ['未知 minSeverity: ' + o.minSeverity] };
  const filtered = minRank ? clean.filter(f => (SEV_RANK[f.severity] != null ? SEV_RANK[f.severity] : 0) >= minRank) : clean;
  const bySeverity = {}, bySource = {}, rules = new Set();
  for (const f of clean) {
    bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
    bySource[f.source] = (bySource[f.source] || 0) + 1;
    rules.add(f.ruleId);
  }
  const targets = dedupe(filtered.map(f => ({ id: f.ruleId + '@' + f.file, ruleId: f.ruleId, file: f.file, line: f.line || null })));
  if (filtered.length === 0 && clean.length > 0) warnings.push('按 minSeverity 过滤后无目标，diff 模式才可继续');
  if (issues.length) return { ok: false, format, issues, warnings };
  return {
    ok: true, file: path.basename(String(file)), format,
    findings: clean, filtered, targets,
    summary: {
      total: clean.length,
      blocking: clean.filter(f => f.blocking).length,
      targetCount: targets.length,
      bySeverity, bySource, rules: Array.from(rules).sort(),
    },
    warnings, issues: [],
  };
}

function toManifest(file, opts) {
  const info = inspectFindings(file, opts);
  if (!info.ok) return info;
  const manifest = {
    version: 1,
    source: info.file,
    format: info.format,
    targets: info.targets.map(t => {
      const f = info.filtered.find(x => x.ruleId === t.ruleId && x.file === t.file);
      return f ? Object.assign({ id: t.id, ruleId: t.ruleId, file: t.file },
        t.line ? { line: t.line } : {},
        { severity: f.severity, blocking: f.blocking }) : t;
    }),
  };
  if (opts && opts.out) fs.writeFileSync(opts.out, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return Object.assign({}, info, { manifest });
}

module.exports = { FORMATS, detectFormat, inspectFindings, toManifest };
