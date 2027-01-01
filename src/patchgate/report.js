'use strict';
const fs = require('fs');
const path = require('path');
const { redactDeep } = require('./redact');

function fmtVal(v) {
  if (v == null) return '-';
  if (typeof v === 'object') return '`' + JSON.stringify(v) + '`';
  return String(v);
}

function buildReport(s) {
  return redactDeep({
    version: '1',
    run_id: s.run_id,
    started_at: s.started_at,
    finished_at: new Date().toISOString(),
    operator: s.operator || null,
    loop_id: s.loop_id || null,
    round: s.round == null ? null : s.round,
    mr_id: s.mr_id || null,
    repo: s.repoRoot || null,
    policy_sha256: s.policy_sha256 || null,
    pack: s.pack || null,
    base_commit: s.base_commit || null,
    patch_sha256: s.patch_sha256 || null,
    changed_files: s.changed_files || [],
    models: s.models || { fixer: null, verifier: null },
    target_mode: s.target_mode || 'resolve',
    targets: s.targets || [],
    scans: s.scans || { before: null, after: null, new_high: [] },
    tests: s.tests || { cmd: null, verdict: 'SKIPPED' },
    test_selection: s.test_selection || null,
    mutation: s.mutation || null,
    policy_checks: s.policy_checks || { violations: [] },
    builtin_advisory: !!s.builtin_advisory,
    suppressed: s.suppressed || [],
    change_integrity: s.change_integrity || null,
    security_invariants: s.security_invariants || [],
    behavior_side_effects: s.behavior_side_effects || [],
    evasion_signals: s.evasion_signals || [],
    anti_evasion: s.anti_evasion || [],
    contract_changes: s.contract_changes || [],
    artifact_anomalies: s.artifact_anomalies || [],
    risk_triggers: s.risk_triggers || [],
    human_review: s.human_review || { mode: 'auto', required: false, triggers: [] },
    verdict: s.verdict || 'FAIL',
    reason_code: s.reason_code == null ? 3 : s.reason_code,
    reason: s.reason || '',
    failures: s.failures || [],
    rollback: s.rollback || 'not-needed',
    ledger: s.ledger_path || null,
    stages: s.stages || [],
  });
}

function renderMarkdown(r) {
  const L = [];
  L.push('# PatchGate 验收报告 — ' + (r.repo || '(未指定仓库)'));
  L.push('');
  L.push('> **' + (r.verdict === 'PASS' ? '✅ PASS' : (r.verdict === 'REVIEW' ? '⚠️ REVIEW（需人工评审）' : '❌ FAIL')) + '** — ' + (r.reason || '') + '（exit ' + r.reason_code + '）');
  L.push('');
  L.push('| 项 | 值 |');
  L.push('| --- | --- |');
  L.push('| run_id | ' + fmtVal(r.run_id) + ' |');
  if (r.mr_id) L.push('| MR / PR | ' + fmtVal(r.mr_id) + ' |');
  if (r.loop_id) L.push('| 闭环 / 轮次 | ' + fmtVal(r.loop_id + ' / R' + r.round) + ' |');
  L.push('| 操作人 | ' + fmtVal(r.operator) + ' |');
  L.push('| base commit | ' + fmtVal(r.base_commit) + ' |');
  L.push('| patch sha256 | ' + fmtVal(r.patch_sha256) + ' |');
  L.push('| policy sha256 | ' + fmtVal(r.policy_sha256) + ' |');
  L.push('| pack | ' + (r.pack ? fmtVal(r.pack.id + '@' + r.pack.version + ' (' + String(r.pack.sha256).slice(0, 12) + '…)') : '-') + ' |');
  L.push('| 回滚 | ' + fmtVal(r.rollback) + ' |');
  L.push('| 台账 | ' + fmtVal(r.ledger) + ' |');
  L.push('');

  L.push('## 目标 finding 前后');
  if (!r.targets || !r.targets.length) L.push(r.target_mode === 'diff' ? '（diff 模式：无预设目标，仅校验无新增高危 + 测试通过 + 无策略违规）' : '（无）');
  else {
    L.push('| 目标 | 补丁前 | 补丁后 |');
    L.push('| --- | --- | --- |');
    for (const t of r.targets) L.push('| ' + t.id + ' | ' + t.pre + ' | ' + t.post + ' |');
  }
  L.push('');

  L.push('## 扫描');
  if (r.scans && r.scans.before) {
    const b = r.scans.before, a = r.scans.after || {};
    L.push('- 补丁前：blocking=' + b.blocking + '，high=' + b.high + '，critical=' + b.critical + '，total=' + b.total);
    if (r.scans.after) L.push('- 补丁后：blocking=' + a.blocking + '，high=' + a.high + '，critical=' + a.critical + '，total=' + a.total);
    const nh = (r.scans.new_high || []);
    L.push('- 新增高危/严重：' + (nh.length ? nh.map(x => x.ruleId + '@' + x.file).join(', ') : '无'));
    const ext = (b.external || []);
    if (ext.length) L.push('- 外部扫描器（前→后）：' + ext.map(x => x.id + ' ' + x.blocking + '→' + ((a.external || []).find(y => y.id === x.id) || {}).blocking).join(', '));
  } else L.push('（未执行）');
  L.push('');

  L.push('## 测试');
  const t = r.tests || {};
  const sel = r.test_selection;
  if (sel) {
    L.push('- 选测模式：' + fmtVal(sel.mode) + '（命令数 ' + (sel.command_count || 0) + '）');
    for (const c of sel.commands || []) L.push('  - `' + c.rule + '` → ' + fmtVal(c.cmd) + '（' + (c.files || []).join(', ') + '）');
    if (sel.uncovered && sel.uncovered.length) L.push('- 未覆盖变更文件：' + sel.uncovered.join(', '));
  }
  L.push('- 命令：' + fmtVal(t.cmd));
  L.push('- 结果：' + fmtVal(t.verdict) + (t.exit_code != null ? '（exit=' + t.exit_code + '）' : ''));
  if (t.summary) L.push('- 摘要：Tests run=' + t.summary.run + ' Failures=' + t.summary.failures + ' Errors=' + t.summary.errors + ' Skipped=' + t.summary.skipped);
  if (t.red_green_required) L.push('- 红→绿校验：' + (t.red_green_verified ? '通过（旧代码+新测试为红，修复后为绿）' : '未通过/未执行'));
  if (r.mutation && r.mutation.enabled) {
    const m = r.mutation;
    L.push('- 变异测试：' + m.status + '（score=' + (m.score == null ? 'n/a' : m.score + '%') +
      '，阈值 ' + m.min_score + '%，killed=' + m.killed + '/' + m.total + '，survived=' + m.survived + '，errors=' + m.errors + '）');
    for (const x of (m.mutants || []).filter(x => x.status !== 'killed')) {
      L.push('  - 存活/异常：' + x.file + ':' + x.line + ' ' + x.op + '（' + x.status + '）');
    }
  }
  L.push('');

  L.push('## 策略与防乱改检查');
  const v = (r.policy_checks && r.policy_checks.violations) || [];
  if (!v.length) L.push('- 违规项：无');
  else for (const x of v) L.push('- ❌ ' + x.code + '：' + x.msg);
  if (r.builtin_advisory) L.push('- 内置扫描器模式：advisory（发现不阻断，外部扫描器为权威）');
  if (r.suppressed && r.suppressed.length) {
    L.push('- 已抑制 finding（' + r.suppressed.length + ' 条）：' + r.suppressed.map(x => x.ruleId + '@' + x.file + (x.line ? ':' + x.line : '')).join(', '));
  }
  if (r.change_integrity) {
    const ci = r.change_integrity;
    const added = ci.added_lines != null ? ci.added_lines : ci.addedLines;
    const removed = ci.removed_lines != null ? ci.removed_lines : ci.removedLines;
    const noise = ci.noise_ratio != null ? ci.noise_ratio : ci.noiseRatio;
    L.push('- 变更文件：' + (ci.files || []).join(', '));
    L.push('- 改动行数：+' + added + ' / -' + removed + '，噪声占比=' + Math.round((noise || 0) * 100) + '%' + (ci.hunks != null ? '，hunks=' + ci.hunks : ''));
  }
  // L3/L5 新增检查的可见性：即使为空也给出明确"未命中"，避免静默
  if (r.security_invariants && r.security_invariants.length) {
    L.push('- 安全不变量命中（' + r.security_invariants.length + '）：' + r.security_invariants.map(x => x.code + '@' + x.file).join(', '));
  }
  if (r.contract_changes && r.contract_changes.length) {
    L.push('- 公共契约变更（' + r.contract_changes.length + '）：');
    for (const c of r.contract_changes.slice(0, 20)) L.push('  - ' + c.code + '：' + c.detail);
  }
  if (r.behavior_side_effects && r.behavior_side_effects.length) {
    L.push('- 行为副作用信号（REVIEW 级，' + r.behavior_side_effects.length + '）：' + r.behavior_side_effects.slice(0, 10).map(x => x.code + '@' + x.file).join(', ') + (r.behavior_side_effects.length > 10 ? ' …' : ''));
  }
  if (r.anti_evasion && r.anti_evasion.length) {
    L.push('- 反规避信号（' + r.anti_evasion.length + '）：' + r.anti_evasion.map(x => x.code + '@' + x.file).join(', '));
  }
  if (r.artifact_anomalies && r.artifact_anomalies.length) {
    L.push('- 产物异常：' + r.artifact_anomalies.map(x => x.code + '@' + x.file).join(', '));
  }
  if (r.human_review && (r.human_review.required || (r.human_review.mode || 'auto') !== 'auto')) {
    L.push('- 人工评审：mode=' + r.human_review.mode + '，required=' + !!r.human_review.required);
    for (const t of r.human_review.triggers || []) L.push('  - [' + t.category + '] ' + t.detail);
    if (r.verdict === 'REVIEW') L.push('  - 审批：`patchgate review approve --ledger <台账> --run-id ' + (r.run_id || '<run_id>') + '`（或 reject）');
  }
  L.push('');

  L.push('## 阶段');
  for (const st of r.stages || []) L.push('- ' + st.stage + '：' + st.status + (st.detail ? ' — ' + st.detail : ''));
  L.push('');
  L.push('_诚实声明：PatchGate 只证明策略定义的检查范围内通过（目标消失 + 测试真绿 + 无策略违规），不证明"修对了"；最终合并前仍需人审 diff。_');
  return L.join('\n') + '\n';
}

function writeReport(reportPath, report) {
  const p = path.resolve(reportPath);
  let jsonPath, mdPath;
  if (p.toLowerCase().endsWith('.json')) { jsonPath = p; mdPath = p.replace(/\.json$/i, '.md'); }
  else if (p.toLowerCase().endsWith('.md')) { mdPath = p; jsonPath = p.replace(/\.md$/i, '.json'); }
  else { fs.mkdirSync(p, { recursive: true }); jsonPath = path.join(p, 'report.json'); mdPath = path.join(p, 'report.md'); }
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(mdPath, renderMarkdown(report));
  return { jsonPath, mdPath };
}

module.exports = { buildReport, renderMarkdown, writeReport };
