#!/usr/bin/env node
'use strict';
// 本地 CI 试运行：按 ci/github-actions/action.yml 的步骤在真实仓库上执行
//   1) patchgate run --report --ledger --events --json（fail-closed 捕获退出码）
//   2) 解析 verdict（缺/坏报告按 FAIL）
//   3) ci/pr-summary.js 生成脱敏 PR 评论
//   4) 生成 artifact manifest（文件清单 + sha256）
//   5) 按 gate 退出码返回（fail-closed）
// 用于在没有远端 CI 的环境里对真实仓库做 dogfooding 验证。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const x = argv[i];
    const next = () => argv[++i];
    if (x === '--repo') a.repo = next();
    else if (x === '--patch') a.patch = next();
    else if (x === '--policy') a.policy = next();
    else if (x === '--findings') a.findings = next();
    else if (x === '--targets') a.targets = next();
    else if (x === '--base') a.base = next();
    else if (x === '--out-dir') a.outDir = next();
    else if (x === '--ledger') a.ledger = next();
    else if (x === '--key-env') a.keyEnv = next();
    else if (x === '--no-enhance') a.noEnhance = true;
    else a._.push(x);
  }
  return a;
}

function sha256File(p) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
  catch (e) { return null; }
}

function main() {
  const a = parseArgs(process.argv);
  const bin = path.resolve(__dirname, '..', 'bin', 'patchgate');
  const prSummary = path.resolve(__dirname, '..', 'ci', 'pr-summary.js');
  const outDir = path.resolve(a.outDir || 'patchgate-out');
  fs.mkdirSync(outDir, { recursive: true });
  const reportPath = path.join(outDir, 'report.json');
  const ledgerPath = path.resolve(a.ledger || path.join(outDir, 'ledger.jsonl'));
  const eventsPath = path.join(outDir, 'events.ndjson');

  const args = ['run', '--repo', path.resolve(a.repo || '.'), '--patch', path.resolve(a.patch),
    '--base', a.base || 'HEAD', '--report', reportPath, '--ledger', ledgerPath, '--events', '--json'];
  if (a.policy) args.push('--policy', path.resolve(a.policy));
  if (a.findings) args.push('--findings', path.resolve(a.findings));
  if (a.targets) args.push('--targets', a.targets);
  if (a.noEnhance) args.push('--no-enhance');

  const env = Object.assign({}, process.env);
  const keyEnv = a.keyEnv || 'PATCHGATE_LEDGER_KEY';
  const started = Date.now();
  const r = spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env, timeout: 30 * 60000,
  });
  const code = r.status == null ? 3 : r.status;
  const durationMs = Date.now() - started;
  fs.writeFileSync(path.join(outDir, 'report.stdout.json'), r.stdout || '', 'utf8');
  fs.writeFileSync(eventsPath, r.stderr || '', 'utf8');
  fs.writeFileSync(path.join(outDir, 'exit.txt'), String(code) + '\n', 'utf8');

  let verdict = 'FAIL';
  let report = null;
  try {
    if (fs.existsSync(reportPath)) {
      report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      if (report && report.verdict) verdict = report.verdict;
    }
  } catch (e) { verdict = 'FAIL'; }

  const pr = spawnSync(process.execPath, [prSummary, '--report', reportPath, '--out', path.join(outDir, 'pr-comment.md')], { encoding: 'utf8' });
  const prStatus = pr.status == null ? 3 : pr.status;

  const files = fs.readdirSync(outDir).sort().map(name => {
    const p = path.join(outDir, name);
    const st = fs.statSync(p);
    return st.isFile() ? { name, bytes: st.size, sha256: sha256File(p) } : { name, dir: true };
  });
  const summary = {
    kind: 'patchgate-ci-trial-run',
    verdict,
    exit_code: code,
    duration_ms: durationMs,
    signed: !!env[keyEnv],
    key_env: keyEnv,
    ledger: ledgerPath,
    report: reportPath,
    pr_comment: path.join(outDir, 'pr-comment.md'),
    pr_summary_exit: prStatus,
    reason_code: report ? report.reason_code : null,
    reason: report ? report.reason : 'report missing/invalid (fail-closed)',
    target_checks: report ? (report.targets || []).map(t => ({ id: t.id, pre: t.pre, post: t.post })) : [],
    policy_checks: report && report.policy_checks ? (report.policy_checks.violations || []).map(v => v.code) : [],
    tests_verdict: report && report.tests ? report.tests.verdict : null,
    rollback: report ? report.rollback : null,
    artifacts: files,
  };
  fs.writeFileSync(path.join(outDir, 'ci-trial-run.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(summary, null, 2));
  process.exit(code);
}

main();
