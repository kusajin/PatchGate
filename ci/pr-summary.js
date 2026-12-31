#!/usr/bin/env node
'use strict';
// PR 评论摘要生成器：从 report.json 生成脱敏 Markdown；fail-closed（缺报告/坏报告按失败处理）
const fs = require('fs');
const path = require('path');
const { redactString } = require('../src/patchgate/redact');

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--report') a.report = argv[++i];
    else if (x.startsWith('--report=')) a.report = x.slice(9);
    else if (x === '--out') a.out = argv[++i];
    else if (x.startsWith('--out=')) a.out = x.slice(6);
    else if (x === '--json') a.json = true;
    else a._.push(x);
  }
  return a;
}

function renderPrComment(r) {
  const L = [];
  const pass = r && r.verdict === 'PASS';
  L.push('## PatchGate 独立验收：' + (pass ? '✅ PASS' : '❌ FAIL'));
  L.push('');
  if (!r) {
    L.push('> 未找到有效 `report.json`，按 fail-closed 视为失败。');
    return L.join('\n') + '\n';
  }
  L.push('> ' + redactString(String(r.reason || '')) + '（exit ' + r.reason_code + '）');
  L.push('');
  L.push('| 项 | 值 |');
  L.push('| --- | --- |');
  L.push('| run_id | `' + (r.run_id || '-') + '` |');
  L.push('| base commit | `' + String(r.base_commit || '-').slice(0, 12) + '` |');
  L.push('| policy sha256 | `' + String(r.policy_sha256 || '-').slice(0, 12) + '` |');
  L.push('| pack | ' + (r.pack ? '`' + r.pack.id + '@' + r.pack.version + '`' : '-') + ' |');
  L.push('| 回滚 | `' + (r.rollback || '-') + '` |');
  L.push('');
  L.push('### 目标 finding');
  if (!r.targets || !r.targets.length) L.push('- （无）');
  else for (const t of r.targets) L.push('- `' + t.id + '`：' + t.pre + ' → ' + t.post);
  L.push('');
  L.push('### 测试');
  const t = r.tests || {};
  L.push('- ' + redactString(String(t.cmd || '-')) + ' → **' + (t.verdict || 'SKIPPED') + '**' + (t.exit_code != null ? ' (exit ' + t.exit_code + ')' : ''));
  if (t.summary) L.push('- Tests run=' + t.summary.run + ' Failures=' + t.summary.failures + ' Errors=' + t.summary.errors + ' Skipped=' + t.summary.skipped);
  if (t.red_green_required) L.push('- 红→绿回放：' + (t.red_green_verified ? '通过' : '未通过'));
  if (r.mutation && r.mutation.enabled) {
    const m = r.mutation;
    L.push('- 变异测试：' + m.status + '（score=' + (m.score == null ? 'n/a' : m.score + '%') + '，阈值 ' + m.min_score + '%，killed=' + m.killed + '/' + m.total + '，survived=' + m.survived + '）');
  }
  if (t.verdict === 'FAIL' && t.output_tail) {
    L.push('');
    L.push('<details><summary>测试失败输出尾部（已脱敏）</summary>');
    L.push('');
    L.push('```text');
    L.push(redactString(String(t.output_tail)).slice(-1800).trim());
    L.push('```');
    L.push('');
    L.push('</details>');
  }
  L.push('');
  L.push('### 策略/防乱改');
  const v = (r.policy_checks && r.policy_checks.violations) || [];
  if (!v.length) L.push('- 无违规');
  else for (const x of v) L.push('- ❌ `' + x.code + '`：' + redactString(String(x.msg || '')));
  L.push('');
  L.push('_PatchGate 只证明策略定义的检查范围内通过；合并前仍需人审 diff。完整报告见 CI artifact。_');
  return L.join('\n') + '\n';
}

function main() {
  const a = parseArgs(process.argv);
  let report = null;
  if (a.report) {
    try { report = JSON.parse(fs.readFileSync(path.resolve(a.report), 'utf8')); }
    catch (e) { report = null; }
  }
  const md = renderPrComment(report);
  if (a.out) {
    const p = path.resolve(a.out);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, md);
  }
  if (a.json) process.stdout.write(JSON.stringify({ status: report ? report.verdict : 'FAIL', reason_code: report ? report.reason_code : 3, comment: md }, null, 2) + '\n');
  else process.stdout.write(md);
  process.exit(report && report.verdict === 'PASS' ? 0 : 3);
}

if (require.main === module) main();
module.exports = { renderPrComment };
