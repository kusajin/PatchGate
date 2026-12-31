'use strict';
// 外部扫描器适配器：支持在隔离 worktree 内执行策略声明的扫描命令，读取 SARIF 2.1.0 或官方预设原生输出。
// 安全边界：外部扫描命令由 policy 显式声明（等同于 tests.cmd），在隔离 worktree 内以 cwd=effRoot 运行；
// 超时或输出不可解析按 ENV_UNAVAILABLE 处理（fail-closed，不当作"无发现"）。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { normalizeOutput, buildScannerCommand, resolveScanners } = require('./scanner-presets');

function parseSarifFindings(input) {
  let obj = input;
  if (typeof input === 'string') obj = JSON.parse(input);
  if (!obj || !Array.isArray(obj.runs)) throw new Error('SARIF 缺少 runs 数组');
  const out = [];
  for (const run of obj.runs) {
    for (const r of (run.results || [])) {
      const loc = (r.locations && r.locations[0] && r.locations[0].physicalLocation) || {};
      const file = (loc.artifactLocation && (loc.artifactLocation.uri || loc.artifactLocation.uriBaseId)) || '';
      const line = (loc.region && loc.region.startLine) || (r.region && r.region.startLine) || 0;
      const props = r.properties || {};
      const level = String(r.level || props.severity || 'warning').toLowerCase();
      let severity = level === 'error' ? 'HIGH' : level === 'warning' ? 'MEDIUM' : 'LOW';
      let blocking = level === 'error';
      if (props.severity) severity = String(props.severity).toUpperCase();
      if (props.blocking != null) blocking = props.blocking === true || props.blocking === 'true';
      out.push({
        ruleId: String(r.ruleId || props.rule || 'sarif-unknown'),
        file, line, severity, blocking,
        disposition: blocking ? 'BLOCKING' : 'INFO',
        source: 'sarif',
      });
    }
  }
  return out;
}

function runExternalScanner(entry, cwd, timeoutMs) {
  const cfg = buildScannerCommand(entry, entry && (entry.id || entry.type));
  if (!cfg || !cfg.cmd) return null;
  const id = cfg.id || 'external';
  const timeout = Math.max(1000, Number(cfg.timeout_min || 3) * 60000);
  const r = spawnSync(cfg.cmd, {
    cwd, shell: true, encoding: 'utf8', timeout: timeoutMs || timeout,
    maxBuffer: 32 * 1024 * 1024, env: Object.assign({}, process.env, { PATCHGATE_SCANNER: id }),
  });
  if (r.error) throw new Error('外部扫描器 ' + id + ' 执行异常: ' + r.error.message);
  if (r.status !== 0) throw new Error('外部扫描器 ' + id + ' 退出码 ' + r.status + ': ' + String(r.stderr || r.stdout || '').slice(0, 300));
  let text;
  if (cfg.out) {
    const p = path.resolve(cwd, cfg.out);
    if (!fs.existsSync(p)) throw new Error('外部扫描器 ' + id + ' 未生成输出: ' + p);
    text = fs.readFileSync(p, 'utf8');
  } else {
    text = r.stdout || '';
  }
  const findings = normalizeOutput(cfg.format, text);
  return { id, findings, count: findings.length, blocking: findings.filter(f => f.blocking).length, format: cfg.format };
}

function runExternalScanners(scanners, cwd, timeoutMs) {
  const results = [];
  for (const entry of resolveScanners(scanners)) {
    const res = runExternalScanner(entry, cwd, timeoutMs);
    if (res) results.push(res);
  }
  return results;
}

function mergeFindings(base, externalResults) {
  const out = [];
  const byKey = new Map();
  for (const f of base) {
    const key = f.ruleId + '@' + f.file + '#' + (f.line || 0);
    if (!byKey.has(key)) { const c = Object.assign({}, f); byKey.set(key, c); out.push(c); }
  }
  for (const res of (externalResults || [])) {
    for (const f of (res.findings || [])) {
      const key = f.ruleId + '@' + f.file + '#' + (f.line || 0);
      const prev = byKey.get(key);
      if (!prev) { const c = Object.assign({}, f); byKey.set(key, c); out.push(c); }
      else if (f.blocking && !prev.blocking) { prev.blocking = true; prev.severity = f.severity; }
    }
  }
  return out;
}

module.exports = { parseSarifFindings, runExternalScanner, runExternalScanners, mergeFindings };
