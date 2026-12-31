'use strict';
const { spawnSync } = require('child_process');
const path = require('path');

const BIN = path.resolve(__dirname, '..', '..', 'bin', 'galamoth');

function scanSummary(findings) {
  const out = { total: findings.length, blocking: 0, high: 0, critical: 0, bySeverity: {} };
  for (const f of findings) {
    if (f.blocking) out.blocking++;
    const sev = String(f.severity || 'UNKNOWN').toUpperCase();
    out.bySeverity[sev] = (out.bySeverity[sev] || 0) + 1;
    if (sev === 'HIGH') out.high++;
    if (sev === 'CRITICAL') out.critical++;
  }
  return out;
}

function runGalamothScan(worktree, opts = {}) {
  const args = [BIN, 'scan', '--json', '--accept-terms'];
  if (opts.noEnhance) args.push('--no-enhance');
  args.push(worktree);
  const env = Object.assign({}, process.env, { GALAMOTH_ACCEPT_TERMS: '1', CI: '1' });
  if (opts.noEnhance) env.GALAMOTH_NO_ENHANCE = '1';
  const r = spawnSync(process.execPath, args, {
    cwd: worktree, encoding: 'utf8', timeout: opts.timeoutMs || 120000,
    maxBuffer: 64 * 1024 * 1024, env,
  });
  if (r.error) throw new Error('内置扫描器执行失败: ' + r.error.message);
  const rawOut = r.stdout || '';
  let parsed;
  try { parsed = JSON.parse(rawOut); }
  catch (e) {
    throw new Error('内置扫描器输出不是 JSON（exit ' + r.status + '）: ' + String(r.stderr || rawOut).slice(0, 300));
  }
  if (!parsed || !Array.isArray(parsed.findings)) {
    throw new Error('内置扫描器输出缺少 findings（exit ' + r.status + '）');
  }
  return {
    scanner: 'galamoth-scan',
    exitCode: r.status,
    verdict: parsed.verdict,
    coverage: parsed.coverage || null,
    findings: parsed.findings,
    stats: parsed.stats || null,
    summary: scanSummary(parsed.findings),
  };
}

module.exports = { runGalamothScan, scanSummary };
