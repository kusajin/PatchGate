'use strict';
// 官方扫描器预设：把 Semgrep / Gitleaks / Trivy / OSV 的原生输出归一化为统一 finding 结构。
// 安全边界：只提取 ruleId/file/line/severity/blocking，绝不把密钥明文（如 gitleaks Secret/Match）写进报告或台账。
const fs = require('fs');
const path = require('path');

const PRESETS = {
  semgrep: {
    label: 'Semgrep', ext: 'sarif', format: 'sarif',
    defaultCmd: (out, cfg) => 'semgrep scan --sarif --output ' + out + ' --config ' + (cfg || 'p/java') + ' .',
  },
  gitleaks: {
    label: 'Gitleaks', ext: 'json', format: 'gitleaks',
    defaultCmd: (out) => 'gitleaks detect --source . --report-format json --report-path ' + out + ' --no-banner --exit-code 0',
  },
  trivy: {
    label: 'Trivy', ext: 'json', format: 'trivy',
    defaultCmd: (out) => 'trivy fs --format json --quiet --output ' + out + ' .',
  },
  osv: {
    label: 'OSV-Scanner', ext: 'json', format: 'osv',
    defaultCmd: (out) => 'osv-scanner --format json --output ' + out + ' .',
  },
};

function asObj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : null; }
function asArr(v) { return Array.isArray(v) ? v : (v == null ? [] : [v]); }
function normSev(s) {
  const x = String(s || '').toUpperCase();
  if (x === 'CRITICAL') return 'CRITICAL';
  if (x === 'HIGH' || x === 'ERROR') return 'HIGH';
  if (x === 'MEDIUM' || x === 'WARNING' || x === 'MODERATE') return 'MEDIUM';
  return 'LOW';
}
function blockBySev(sev, minSev) {
  const rank = { CRITICAL: 3, HIGH: 2, MEDIUM: 1, LOW: 0 };
  const min = rank[String(minSev || 'HIGH').toUpperCase()] != null ? rank[String(minSev).toUpperCase()] : 2;
  return (rank[sev] || 0) >= min;
}

function parseSemgrepNative(obj) {
  return asArr(obj.results).map(r => {
    const sev = normSev(r.extra && r.extra.severity);
    const blocking = blockBySev(sev, 'MEDIUM');
    return {
      ruleId: String(r.check_id || 'semgrep-unknown'),
      file: String(r.path || ''),
      line: Number((r.start && r.start.line) || 0),
      severity: sev, blocking,
      disposition: blocking ? 'BLOCKING' : 'INFO', source: 'semgrep',
    };
  });
}

function parseGitleaks(obj) {
  // 只取元数据，忽略 Secret / Match 等明文字段
  return asArr(obj).map(r => ({
    ruleId: 'gitleaks:' + String(r.RuleID || r.ruleId || 'secret'),
    file: String(r.File || r.file || ''),
    line: Number(r.StartLine || r.startLine || 0),
    severity: 'HIGH', blocking: true,
    disposition: 'BLOCKING', source: 'gitleaks',
  }));
}

function parseTrivy(obj) {
  const out = [];
  for (const res of asArr(obj.Results)) {
    const target = String(res.Target || obj.ArtifactName || '');
    for (const v of asArr(res.Vulnerabilities)) {
      const sev = normSev(v.Severity);
      const blocking = blockBySev(sev, 'HIGH');
      out.push({
        ruleId: 'trivy-cve:' + String(v.VulnerabilityID || 'unknown'),
        file: target, line: 0, severity: sev, blocking,
        disposition: blocking ? 'BLOCKING' : 'INFO', source: 'trivy',
      });
    }
    for (const m of asArr(res.Misconfigurations)) {
      const sev = normSev(m.Severity);
      const blocking = blockBySev(sev, 'HIGH');
      out.push({
        ruleId: 'trivy-misconf:' + String(m.ID || 'unknown'),
        file: target, line: Number(m.CauseMetadata && m.CauseMetadata.StartLine || 0),
        severity: sev, blocking,
        disposition: blocking ? 'BLOCKING' : 'INFO', source: 'trivy',
      });
    }
  }
  return out;
}

function osvSeverity(v) {
  if (v.database_specific && v.database_specific.severity) return normSev(v.database_specific.severity);
  for (const s of asArr(v.severity)) {
    const score = String(s.score || '');
    const m = score.match(/CVSS:[0-9.]+\/AV:[^/]+\/[^/]+\/[^/]+\/[^/]+\/[^/]+\/([A-Z]):/i);
    if (m) return normSev(m[1] === 'N' ? 'LOW' : m[1] === 'L' ? 'LOW' : m[1] === 'M' ? 'MEDIUM' : m[1] === 'H' ? 'HIGH' : 'CRITICAL');
  }
  return 'HIGH';
}

function parseOsv(obj) {
  const out = [];
  for (const r of asArr(obj.results)) {
    for (const p of asArr(r.packages)) {
      const pkg = asObj(p.package) || {};
      const file = String((r.source && r.source.path) || (pkg.name ? pkg.name + '@' + (pkg.version || '') : ''));
      for (const v of asArr(p.vulnerabilities)) {
        const sev = osvSeverity(v);
        const blocking = blockBySev(sev, 'HIGH');
        out.push({
          ruleId: 'osv:' + String(typeof v === 'string' ? v : (v.id || 'unknown')),
          file, line: 0, severity: sev, blocking,
          disposition: blocking ? 'BLOCKING' : 'INFO', source: 'osv',
        });
      }
    }
  }
  return out;
}

function normalizeOutput(format, text) {
  let obj = text;
  if (typeof text === 'string') obj = JSON.parse(text);
  if (format === 'sarif') {
    if (obj && Array.isArray(obj.runs)) {
      const { parseSarifFindings } = require('./adapters');
      return parseSarifFindings(obj);
    }
    return parseSemgrepNative(obj || {}); // Semgrep 原生 JSON（results[].check_id）
  }
  if (format === 'semgrep') return parseSemgrepNative(obj || {});
  if (format === 'gitleaks') return parseGitleaks(obj);
  if (format === 'trivy') return parseTrivy(obj || {});
  if (format === 'osv') return parseOsv(obj || {});
  throw new Error('未知扫描器输出格式: ' + format);
}

function buildScannerCommand(entry, id) {
  const type = entry && entry.type;
  const preset = PRESETS[type];
  const out = entry.out || (preset ? '.patchgate/' + (id || type) + '.' + preset.ext : null);
  const format = entry.format || (preset && preset.format) || 'sarif';
  let cmd = entry.cmd;
  if (cmd && out) cmd = cmd.replace(/\{out\}/g, out);
  else if (!cmd && preset) cmd = preset.defaultCmd(out || ('.patchgate/' + (id || type) + '.' + preset.ext), entry.config);
  return { id: id || type || 'external', cmd: cmd || null, out: out || null, format, type: type || null, timeout_min: entry.timeout_min || null };
}

function resolveScanners(scanners) {
  return (scanners || []).filter(s => s && (s.cmd || s.type) && s.id !== 'galamoth-scan')
    .map(s => buildScannerCommand(s, s.id || s.type));
}

module.exports = { PRESETS, normalizeOutput, buildScannerCommand, resolveScanners,
  parseSemgrepNative, parseGitleaks, parseTrivy, parseOsv };
