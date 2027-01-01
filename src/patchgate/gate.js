'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const { loadPolicy, resolvePolicyPath } = require('./policy');
const { resolvePackDir, loadPack, mergePackIntoPolicy } = require('./pack');
const { parseUnifiedDiff, changedFiles, filterDiff, checkDiff, scanEvasionSignals } = require('./diff');
const { diffContract } = require('./contract');
const targetsMod = require('./targets');
const gitMod = require('./git');
const { runGalamothScan } = require('./scanner');
const { runExternalScanners, mergeFindings } = require('./adapters');
const { checkTestCmd, runTests } = require('./tester');
const { selectTests } = require('./test-selection');
const { runMutationTesting } = require('./mutation');
const { appendLedger } = require('./ledger');
const { isTestFile, norm, matches: globMatches } = require('./glob');
const { DEFAULT_RISK_CHECKS } = require('./policy');
const reportMod = require('./report');

const EX = {
  PASS: 0, TARGET_STILL_PRESENT: 1, ENV_UNAVAILABLE: 2, INVALID_INPUT: 3,
  TEST_FAILED: 4, INVALID_TARGET: 5, PATCH_FAILED: 6, POLICY_VIOLATION: 7, ROLLBACK_FAILED: 8,
  REVIEW_REQUIRED: 9,
};
const PRIORITY = [
  EX.INVALID_INPUT, EX.INVALID_TARGET, EX.PATCH_FAILED, EX.POLICY_VIOLATION,
  EX.TARGET_STILL_PRESENT, EX.ENV_UNAVAILABLE, EX.TEST_FAILED, EX.ROLLBACK_FAILED,
];

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

function summarize(scan) {
  const s = scan.summary || {};
  return {
    verdict: scan.verdict,
    blocking: s.blocking || 0,
    high: s.high || 0,
    critical: s.critical || 0,
    total: s.total != null ? s.total : (scan.findings || []).length,
    bySeverity: s.bySeverity || {},
    coverage: scan.coverage || null,
  };
}

// 新增高危判定按 (ruleId, file, severity) 的补丁前后计数差计算：
// 兼容行号漂移（同一 finding 因插入行而移动不算新增），同时能捕获同文件同规则新增第二条高危。
function newHighFindings(pre, post) {
  const key = f => f.ruleId + '@' + norm(f.file) + '|' + String(f.severity || '').toUpperCase();
  const isHigh = f => f.blocking && /^(HIGH|CRITICAL)$/i.test(String(f.severity));
  const count = scan => {
    const m = new Map();
    for (const f of (scan.findings || [])) {
      if (!isHigh(f)) continue;
      const k = key(f);
      m.set(k, (m.get(k) || 0) + 1);
    }
    return m;
  };
  const before = count(pre), after = count(post);
  const out = [];
  for (const f of (post.findings || [])) {
    if (!isHigh(f)) continue;
    const k = key(f);
    const taken = out.filter(x => key(x) === k).length;
    if ((before.get(k) || 0) + taken < (after.get(k) || 0)) out.push(f);
  }
  return out;
}

function recountSummary(scan) {
  const fs = scan.findings || [];
  const s = Object.assign({}, scan.summary || {});
  s.blocking = fs.filter(f => f.blocking).length;
  s.high = fs.filter(f => f.blocking && /^HIGH$/i.test(String(f.severity))).length;
  s.critical = fs.filter(f => f.blocking && /^CRITICAL$/i.test(String(f.severity))).length;
  s.total = fs.length;
  return s;
}

function withFindings(scan, findings) {
  return Object.assign({}, scan, { findings, summary: recountSummary(Object.assign({}, scan, { findings })) });
}

// 内置扫描器（galamoth-scan）可被 policy 标为 advisory：保留发现但不阻断（外部扫描器为权威时的误报治理）。
function isBuiltinAdvisory(policy) {
  return (policy.scanners || []).some(s => s && s.id === 'galamoth-scan' && s.mode === 'advisory');
}
function applyBuiltinMode(scan, policy) {
  if (!isBuiltinAdvisory(policy)) return scan;
  const findings = (scan.findings || []).map(f => f.blocking
    ? Object.assign({}, f, { blocking: false, disposition: 'ADVISORY', advisory: true })
    : f);
  return withFindings(scan, findings);
}

// 策略级误报抑制：suppressions[] 按 ruleId(可 glob) + file(glob) + 可选 line 精确匹配；
// 命中项从阻断/新增高危/目标匹配中剔除，但会在报告 suppressed 中留痕（不静默消失）。
function suppressionActive(s, nowMs) {
  if (!s.expires) return true;
  const t = Date.parse(s.expires);
  return Number.isFinite(t) ? t >= nowMs : false;
}
function applySuppressions(findings, suppressions, nowMs) {
  const list = (suppressions || []).filter(s => suppressionActive(s, nowMs));
  if (!list.length) return { kept: findings, suppressed: [] };
  const kept = [], suppressed = [];
  for (const f of findings) {
    const hit = list.find(s =>
      (s.ruleId === '*' || globMatches(f.ruleId || '', s.ruleId)) &&
      globMatches(f.file || '', s.file) &&
      (s.line == null || Number(s.line) === Number(f.line)));
    if (hit) suppressed.push({ ruleId: f.ruleId, file: f.file, line: f.line, reason: hit.reason || '', expires: hit.expires || null });
    else kept.push(f);
  }
  return { kept, suppressed };
}
function mergeSuppressed(a, b) {
  const seen = new Set(), out = [];
  for (const x of [...(a || []), ...(b || [])]) {
    const k = x.ruleId + '@' + x.file + '#' + x.line;
    if (seen.has(k)) continue;
    seen.add(k); out.push(x);
  }
  return out;
}

function runGate(opts = {}) {
  const startedAt = new Date().toISOString();
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex');
  const repoRoot = path.resolve(opts.repo || process.cwd());
  const state = {
    run_id: runId, started_at: startedAt, operator: (() => { try { return os.userInfo().username; } catch (e) { return null; } })(),
    repoRoot, policy_sha256: null, pack: null, base_commit: null, patch_sha256: null,
    loop_id: opts.loopId || null, round: opts.round == null ? null : opts.round,
    mr_id: opts.mr || process.env.PATCHGATE_MR_ID || null,
    models: opts.models || { fixer: null, verifier: 'patchgate' },
    changed_files: [], targets: [], scans: { before: null, after: null, new_high: [] },
    tests: { cmd: null, verdict: 'SKIPPED' }, test_selection: null, policy_checks: { violations: [] },
    suppressed: [], builtin_advisory: false, target_mode: 'resolve',
    change_integrity: null, stages: [], failures: [],
    security_invariants: [], behavior_side_effects: [], evasion_signals: [], anti_evasion: [],
    contract_changes: [], artifact_anomalies: [], risk_triggers: [],
    human_review: { mode: 'auto', required: false, triggers: [] },
  };
  const failures = state.failures;
  const events = [];
  const emit = (stage, status, detail) => {
    const ev = { stage, status, detail: detail || '', at: new Date().toISOString() };
    state.stages.push(ev); events.push(ev);
    if (typeof opts.onEvent === 'function') { try { opts.onEvent(ev); } catch (e) { /* ignore */ } }
  };
  const fail = (code, reason, extra) => { failures.push(Object.assign({ code, reason }, extra || {})); };
  // 人审风险清单：REVIEW 级信号（默认不 FAIL），由 human_review 开关消费（auto 忽略 / on_risk 或 required 触发 exit 9）
  const addRiskTriggers = (category, items) => {
    for (const it of (Array.isArray(items) ? items : [items])) state.risk_triggers.push({ category, detail: String(it) });
  };
  const worktrees = [];
  let finalized = false;
  let ledgerPath = null;
  let ledgerKey = null;
  let ledgerPrivateKey = null;

  function finalize() {
    if (finalized) return { exitCode: state.reason_code, report: lastReport, markdown: lastMarkdown, events };
    finalized = true;
    let cleanupOk = true;
    for (const w of worktrees.splice(0)) {
      const r = gitMod.removeWorktree(repoRoot, w);
      if (!r.ok) cleanupOk = false;
    }
    const computeVerdict = () => {
      let code = PRIORITY.find(c => failures.some(f => f.code === c));
      if (code === undefined) code = EX.PASS;
      let reason = failures.filter(f => f.code === code).map(f => f.reason).filter(Boolean).join('; ');
      if (code === EX.PASS) reason = (state.target_mode === 'diff' && (!state.targets || state.targets.length === 0))
        ? 'PASS：diff 模式无新增高危 + 测试通过 + 无策略违规'
        : 'PASS：目标已消失 + 测试通过 + 无策略违规';
      if (code !== EX.PASS && !cleanupOk) { code = EX.ROLLBACK_FAILED; reason = '回滚/清理隔离 worktree 失败'; }
      return { code, reason, rollback: code === EX.PASS ? 'not-needed' : (cleanupOk ? 'discarded-isolated-worktree' : 'rollback-failed') };
    };
    let v = computeVerdict();
    // L6 人审开关：机械检查全部通过（且未被 enforce 规则拒绝）时，按 human_review.mode 决定是否需要人工评审
    if (v.code === EX.PASS) {
      const hrMode = state.human_review.mode || 'auto';
      let triggers = [];
      if (hrMode === 'required') {
        triggers = [{ category: 'HUMAN_REVIEW_REQUIRED', detail: 'human_review.mode=required：机械检查通过，等待人工评审放行' }];
      } else if (hrMode === 'on_risk') {
        const allowed = state.human_review.risk_checks || DEFAULT_RISK_CHECKS;
        triggers = state.risk_triggers.filter(t => allowed.includes(t.category));
      }
      if (triggers.length) {
        state.human_review.required = true;
        state.human_review.triggers = triggers;
        v = {
          code: EX.REVIEW_REQUIRED,
          reason: 'REVIEW：机械检查通过，需人工评审后放行（' + [...new Set(triggers.map(t => t.category))].join(', ') + '）',
          rollback: 'not-needed',
        };
      }
    }
    state.verdict = v.code === EX.PASS ? 'PASS' : (v.code === EX.REVIEW_REQUIRED ? 'REVIEW' : 'FAIL');
    state.reason_code = v.code; state.reason = v.reason; state.rollback = v.rollback;
    state.ledger_path = ledgerPath;
    state.policy_checks = { violations: failures.filter(f => f.code === EX.POLICY_VIOLATION).map(f => ({ code: f.check || 'POLICY_VIOLATION', msg: f.reason })) };
    // 配置台账却写入失败时必须 fail-closed：否则 PASS 会丢失审计证据
    let ledgerOk = true, ledgerErr = null;
    if (ledgerPath) {
      try { appendLedger(ledgerPath, reportMod.buildReport(state), { key: ledgerKey, privateKey: ledgerPrivateKey }); }
      catch (e) {
        ledgerOk = false; ledgerErr = e.message;
        fail(EX.ENV_UNAVAILABLE, '写台账失败: ' + e.message);
        v = computeVerdict();
        state.verdict = 'FAIL'; state.reason_code = v.code; state.reason = v.reason; state.rollback = v.rollback;
      }
    }
    emit('verdict', v.code === EX.PASS ? 'ok' : (v.code === EX.REVIEW_REQUIRED ? 'warn' : 'fail'), 'exit ' + v.code + ' — ' + v.reason);
    emit('report', 'ok', opts.report ? 'written to ' + path.resolve(opts.report) : 'not written (no --report)');
    if (ledgerPath) emit('ledger', ledgerOk ? 'ok' : 'fail', ledgerOk ? ledgerPath : '写台账失败: ' + ledgerErr);
    // 重建报告以包含 ledger 阶段事件，再落盘，保证 stdout JSON 与 report.json 一致
    const report = reportMod.buildReport(state);
    const markdown = reportMod.renderMarkdown(report);
    if (opts.report) {
      try { reportMod.writeReport(path.resolve(opts.report), report); }
      catch (e) { emit('report', 'warn', '写报告失败: ' + e.message); }
    }
    lastReport = report; lastMarkdown = markdown;
    return { exitCode: v.code, report, markdown, events };
  }
  let lastReport = null, lastMarkdown = '';

  try {
    // ---------- preflight ----------
    emit('preflight', 'start', repoRoot);
    if (!fs.existsSync(repoRoot) || !fs.statSync(repoRoot).isDirectory()) {
      fail(EX.INVALID_INPUT, '仓库目录不存在: ' + repoRoot); return finalize();
    }
    if (!opts.patch) { fail(EX.INVALID_INPUT, '缺少 --patch <diff 文件>'); return finalize(); }
    const patchPath = path.resolve(opts.patch);
    if (!fs.existsSync(patchPath)) { fail(EX.INVALID_INPUT, '补丁文件不存在: ' + patchPath); return finalize(); }
    const patchText = fs.readFileSync(patchPath, 'utf8');
    if (!patchText.trim()) { fail(EX.INVALID_INPUT, '补丁文件为空'); return finalize(); }
    state.patch_sha256 = sha256(patchText);

    const policyPath = resolvePolicyPath(repoRoot, opts.policy);
    if (!policyPath) { fail(EX.INVALID_INPUT, '未找到 policy（用 --policy 指定 patchgate.yml）'); return finalize(); }
    let policy;
    try {
      const pi = loadPolicy(policyPath);
      policy = pi.policy; state.policy_sha256 = pi.sha256;
      ledgerPath = opts.ledger ? path.resolve(opts.ledger) : (policy.ledger && policy.ledger.path ? path.resolve(repoRoot, policy.ledger.path) : null);
      const signKeyEnv = (policy.ledger && policy.ledger.sign_key_env) || 'PATCHGATE_LEDGER_KEY';
      // Ed25519 优先（PATCHGATE_LEDGER_PRIVKEY，PEM 内容或路径）；否则退回 HMAC 对称签名
      ledgerPrivateKey = opts.ledgerPrivateKey || process.env.PATCHGATE_LEDGER_PRIVKEY || null;
      ledgerKey = ledgerPrivateKey ? null : (opts.ledgerKey || process.env[signKeyEnv] || null);
      // L6 人审开关（PRD §20.2）：auto=全自动；required=机械通过后仍需人审；on_risk=命中风险清单才需人审
      const hr = policy.human_review || {};
      state.human_review.mode = hr.mode || 'auto';
      state.human_review.risk_checks = Array.isArray(hr.risk_checks) && hr.risk_checks.length ? hr.risk_checks : DEFAULT_RISK_CHECKS;
    } catch (e) { fail(EX.INVALID_INPUT, '加载 policy 失败: ' + e.message); return finalize(); }

    if (policy.pack) {
      const pdir = resolvePackDir(policy, repoRoot);
      if (!pdir) { fail(EX.INVALID_INPUT, 'pack 未找到: ' + (typeof policy.pack === 'string' ? policy.pack : policy.pack.id)); return finalize(); }
      try {
        const pk = loadPack(pdir);
        policy = mergePackIntoPolicy(policy, pk);
        state.pack = { id: pk.pack.id, version: pk.pack.version, sha256: pk.sha256, bug_classes: (pk.pack.bug_classes || []).map(b => b.id), dir: pdir };
      } catch (e) { fail(EX.INVALID_INPUT, '加载 pack 失败: ' + e.message); return finalize(); }
    }
    const selMode = policy.tests.selection && policy.tests.selection.mode ? policy.tests.selection.mode : 'static';
    if (policy.tests.required !== false && !policy.tests.cmd && selMode === 'static') {
      fail(EX.INVALID_INPUT, 'policy.tests.cmd 未配置（tests.required=true 且 selection.mode=static）'); return finalize();
    }
    if (policy.tests.cmd) state.tests.cmd = policy.tests.cmd;
    state.target_mode = (policy.targets && policy.targets.mode) || 'resolve';

    const parsed = parseUnifiedDiff(patchText);
    const files = changedFiles(parsed);
    if (!files.length) { fail(EX.PATCH_FAILED, '补丁中没有可识别的文件改动'); return finalize(); }
    state.changed_files = files;

    if (!gitMod.isGitRepo(repoRoot)) { fail(EX.INVALID_INPUT, '目标不是 git 仓库: ' + repoRoot); return finalize(); }
    let baseCommit;
    try { baseCommit = gitMod.resolveCommit(repoRoot, opts.base || 'HEAD'); }
    catch (e) { fail(EX.INVALID_INPUT, e.message); return finalize(); }
    state.base_commit = baseCommit;

    const diffCheck = checkDiff(patchText, policy);
    state.change_integrity = {
      files: diffCheck.files, forbidden: diffCheck.forbidden, disabled_tests: diffCheck.disabledTests,
      tests_deleted: diffCheck.testsDeleted, tests_modified: diffCheck.testsModified,
      assertions_weakened: diffCheck.assertionsWeakened, binary_files: diffCheck.binaryFiles,
      added_lines: diffCheck.addedLines, removed_lines: diffCheck.removedLines,
      changed_lines: diffCheck.changedLines, noise_ratio: diffCheck.noiseRatio, hunks: diffCheck.hunks,
    };
    state.security_invariants = diffCheck.securityInvariants || [];
    state.behavior_side_effects = diffCheck.behaviorSideEffects || [];
    state.evasion_signals = diffCheck.evasionSignals || [];
    // REVIEW 级信号 → 人审风险清单（是否触发 exit 9 由 human_review.mode 决定）
    if (policy.invariants && policy.invariants.mode === 'advisory') {
      addRiskTriggers('SECURITY_INVARIANT_REVIEW', state.security_invariants.map(x => x.code + '@' + x.file));
    }
    addRiskTriggers('BEHAVIOR_SIDE_EFFECT', state.behavior_side_effects.map(x => x.code + '@' + x.file + (x.line ? ': ' + x.line : '')));
    // tests.test_modification=advisory：修改已有测试文件不硬阻断，转人审风险信号（合法重构走 REVIEW→approve）
    if (policy.tests && policy.tests.test_modification === 'advisory' && diffCheck.testsModified && diffCheck.testsModified.length) {
      addRiskTriggers('TEST_MODIFIED', diffCheck.testsModified);
    }
    const testCmdViolations = checkTestCmd(policy.tests.cmd, policy);
    emit('preflight', 'ok', 'base=' + baseCommit.slice(0, 10) + ' files=' + files.length);

    // ---------- isolated worktree ----------
    let wt, effRoot;
    const subdir = gitMod.subdirOf(repoRoot);
    try {
      wt = gitMod.createWorktree(repoRoot, baseCommit); worktrees.push(wt);
      effRoot = subdir ? path.join(wt, subdir) : wt;
    } catch (e) { fail(EX.ENV_UNAVAILABLE, e.message); return finalize(); }

    // ---------- pre_scan ----------
    emit('pre_scan', 'start', '内置扫描器（补丁前）');
    const nowMs = Date.now();
    state.builtin_advisory = isBuiltinAdvisory(policy);
    let pre;
    try { pre = applyBuiltinMode(runGalamothScan(effRoot, { noEnhance: !!opts.noEnhance }), policy); }
    catch (e) { fail(EX.ENV_UNAVAILABLE, '补丁前扫描失败: ' + e.message); return finalize(); }
    let extPre = [];
    try { extPre = runExternalScanners(policy.scanners, effRoot); }
    catch (e) { fail(EX.ENV_UNAVAILABLE, '补丁前外部扫描失败: ' + e.message); return finalize(); }
    if (extPre.length) pre = withFindings(pre, mergeFindings(pre.findings || [], extPre));
    {
      const sup = applySuppressions(pre.findings, policy.suppressions, nowMs);
      pre = withFindings(pre, sup.kept);
      state.suppressed = mergeSuppressed(state.suppressed, sup.suppressed);
    }
    state.scans.before = summarize(pre);
    state.scans.before.external = extPre.map(x => ({ id: x.id, format: x.format, count: x.count, blocking: x.blocking }));

    let targets = [];
    try {
      if (opts.findings) targets = targetsMod.loadTargetsFromFile(path.resolve(opts.findings));
      else if (opts.targets) targets = targetsMod.parseTargetsArg(opts.targets);
      else if (policy.targets && Array.isArray(policy.targets.ids)) targets = targetsMod.parseTargetsArg(policy.targets.ids.join(','));
    } catch (e) { fail(EX.INVALID_TARGET, '解析目标失败: ' + e.message); return finalize(); }
    if (!targets.length && state.target_mode !== 'diff') {
      fail(EX.INVALID_TARGET, '未提供目标 finding（--findings 或 --targets）；空目标拒绝运行（防假绿）');
      return finalize();
    }
    const invalidTargets = [];
    state.targets = targets.map(t => {
      const hits = pre.findings.filter(f => targetsMod.matchTarget(t, f));
      const blockingHits = hits.filter(f => f.blocking);
      if (!blockingHits.length) invalidTargets.push(t.id + (hits.length ? '（存在但不阻断）' : '（补丁前未命中）'));
      return { id: t.id, pre: blockingHits.length ? 'blocking' : 'not-found', post: 'pending' };
    });
    if (invalidTargets.length) {
      fail(EX.INVALID_TARGET, '无效目标（补丁前必须命中且阻断）: ' + invalidTargets.join('; '));
      return finalize();
    }
    emit('pre_scan', 'ok', 'targets=' + targets.length + ' blocking=' + state.scans.before.blocking);

    // ---------- apply_patch ----------
    emit('apply_patch', 'start', '隔离 worktree 应用补丁');
    const ap = gitMod.applyPatch(wt, patchText);
    if (ap.status !== 0) { fail(EX.PATCH_FAILED, 'git apply 失败: ' + (ap.stderr || ap.stdout)); return finalize(); }
    // 清理预扫描生成的工具目录（含外部扫描器输出），避免进入候选提交
    for (const d of ['.galamoth', '.patchgate']) {
      try { fs.rmSync(path.join(wt, d), { recursive: true, force: true }); } catch (e) { /* ignore */ }
      if (subdir) { try { fs.rmSync(path.join(effRoot, d), { recursive: true, force: true }); } catch (e) { /* ignore */ } }
    }
    const cm = gitMod.commitAll(wt, 'patchgate candidate');
    if (cm.status !== 0) { fail(EX.PATCH_FAILED, '候选提交失败: ' + (cm.stderr || cm.stdout)); return finalize(); }
    if (!gitMod.isClean(wt)) { fail(EX.PATCH_FAILED, '候选提交后工作区仍不干净'); return finalize(); }
    emit('apply_patch', 'ok', 'candidate committed');

    // ---------- policy_check ----------
    emit('policy_check', 'start', '防乱改/策略检查');
    for (const v of diffCheck.violations) fail(EX.POLICY_VIOLATION, v.msg, { check: v.code });
    for (const v of testCmdViolations) fail(EX.POLICY_VIOLATION, v.msg, { check: v.code });
    emit('policy_check', diffCheck.violations.length || testCmdViolations.length ? 'fail' : 'ok',
      'violations=' + (diffCheck.violations.length + testCmdViolations.length));

    // ---------- contract_check（CI-05 公共契约变更，PRD §20.3） ----------
    // 仅补丁涉及 .java 时执行（契约提取仅支持 Java；其它语言仓库零开销跳过）。
    // 注意：wt 在 apply_patch 后已被提交为候选提交，所以"改前"必须另建一个 base worktree 临时对比。
    const cc = policy.contract_check || {};
    if (cc.enabled !== false && files.some(f => String(f).endsWith('.java'))) {
      emit('contract_check', 'start', 'base 与候选提交的公共签名对比（Java）');
      let wtC = null;
      try {
        wtC = gitMod.createWorktree(repoRoot, baseCommit); worktrees.push(wtC);
        const cd = diffContract(wtC, effRoot);
        state.contract_changes = cd.changes || [];
        if (cd.skipped) {
          emit('contract_check', 'ok', 'skipped=' + cd.skipped);
        } else if (cd.violations.length) {
          if ((cc.mode || 'enforce') === 'enforce') {
            for (const v of cd.violations) fail(EX.POLICY_VIOLATION, '公共契约变更: ' + v.msg, { check: v.code });
            emit('contract_check', 'fail', 'changes=' + cd.changes.length);
          } else {
            addRiskTriggers('CONTRACT_CHANGED', cd.changes.map(c => c.code + ': ' + c.detail));
            emit('contract_check', 'warn', 'advisory changes=' + cd.changes.length);
          }
        } else emit('contract_check', 'ok', 'no contract change');
      } catch (e) { emit('contract_check', 'warn', '契约对比异常: ' + e.message); }
      finally { if (wtC) { gitMod.removeWorktree(repoRoot, wtC); const wi = worktrees.indexOf(wtC); if (wi >= 0) worktrees.splice(wi, 1); } }
    }

    // ---------- artifact_check（CI-14 symlink / 超大文件） ----------
    {
      const art = policy.artifact || {};
      const anomalies = [];
      for (const f of files) {
        const p = path.join(effRoot, subdir ? norm(f).startsWith(subdir + '/') ? norm(f).slice(subdir.length + 1) : norm(f) : norm(f));
        let st = null;
        try { st = fs.lstatSync(p); } catch (e) { continue; }
        if (st.isSymbolicLink()) anomalies.push({ code: 'SYMLINK_FILE', file: f });
        const maxBytes = (art.max_file_bytes != null ? art.max_file_bytes : (policy.thresholds && policy.thresholds.max_file_bytes)) || null;
        if (maxBytes != null && st.isFile() && st.size > maxBytes) anomalies.push({ code: 'OVERSIZED_FILE', file: f, size: st.size, limit: maxBytes });
      }
      state.artifact_anomalies = anomalies;
      if (anomalies.length) {
        const sym = anomalies.filter(a => a.code === 'SYMLINK_FILE');
        if (sym.length && art.forbid_symlink !== false) {
          fail(EX.POLICY_VIOLATION, '补丁包含 symlink 文件: ' + sym.map(a => a.file).join(', '), { check: 'SYMLINK_FILE' });
        }
        const overs = anomalies.filter(a => a.code === 'OVERSIZED_FILE');
        if (overs.length) addRiskTriggers('ARTIFACT_ANOMALY', overs.map(a => a.code + ': ' + a.file + ' (' + a.size + 'B)'));
      }
    }

    // ---------- post_scan ----------
    emit('post_scan', 'start', '内置扫描器（补丁后）');
    let post;
    try { post = applyBuiltinMode(runGalamothScan(effRoot, { noEnhance: !!opts.noEnhance }), policy); }
    catch (e) { fail(EX.ENV_UNAVAILABLE, '补丁后扫描失败: ' + e.message); return finalize(); }
    let extPost = [];
    try { extPost = runExternalScanners(policy.scanners, effRoot); }
    catch (e) { fail(EX.ENV_UNAVAILABLE, '补丁后外部扫描失败: ' + e.message); return finalize(); }
    if (extPost.length) post = withFindings(post, mergeFindings(post.findings || [], extPost));
    {
      const sup = applySuppressions(post.findings, policy.suppressions, nowMs);
      post = withFindings(post, sup.kept);
      state.suppressed = mergeSuppressed(state.suppressed, sup.suppressed);
    }
    state.scans.after = summarize(post);
    state.scans.after.external = extPost.map(x => ({ id: x.id, format: x.format, count: x.count, blocking: x.blocking }));

    let targetStill = 0;
    for (const t of state.targets) {
      const tg = targets.find(x => x.id === t.id);
      const hits = post.findings.filter(f => targetsMod.matchTarget(tg, f));
      const still = hits.some(f => f.blocking);
      t.post = still ? 'still-blocking' : 'resolved';
      if (still) targetStill++;
    }
    if (targetStill) fail(EX.TARGET_STILL_PRESENT, targetStill + '/' + state.targets.length + ' 个目标 finding 补丁后仍阻断');

    const newHigh = newHighFindings(pre, post);
    state.scans.new_high = newHigh.map(f => ({ ruleId: f.ruleId, file: f.file, line: f.line, severity: f.severity }));
    const th = policy.thresholds || {};
    const newCritical = newHigh.filter(f => /^CRITICAL$/i.test(String(f.severity))).length;
    const newHighOnly = newHigh.length - newCritical;
    if (th.max_new_critical != null && newCritical > th.max_new_critical) {
      fail(EX.POLICY_VIOLATION, '新增 Critical finding ' + newCritical + ' 条（阈值 ' + th.max_new_critical + '）', { check: 'NEW_CRITICAL' });
    }
    if (th.max_new_high != null && newHighOnly > th.max_new_high) {
      fail(EX.POLICY_VIOLATION, '新增 High finding ' + newHighOnly + ' 条（阈值 ' + th.max_new_high + '）', { check: 'NEW_HIGH' });
    }
    emit('post_scan', 'ok', 'blocking=' + state.scans.after.blocking + ' targetStill=' + targetStill + ' newHigh=' + newHigh.length);

    // ---------- anti_evasion（CI-11 反规避：目标规则消失但等价模式可能仍在） ----------
    const ae = policy.anti_evasion || {};
    if (ae.enabled !== false) {
      emit('anti_evasion', 'start', '独立复扫 + 文本层规避信号');
      const aeHits = [];
      // 1) 文本层启发式（字符串拆分/压制注解）；resolve 模式仅看目标 finding 所在文件，diff 模式看全部
      const targetFiles = new Set();
      for (const t of state.targets) for (const f of (pre.findings || [])) if (targetsMod.matchTarget(t, f)) targetFiles.add(norm(f.file));
      const scopeFiles = targetFiles.size ? targetFiles : null;
      for (const sig of scanEvasionSignals(parsed)) {
        if (!scopeFiles || scopeFiles.has(norm(sig.file))) aeHits.push({ source: 'text', code: sig.code, file: sig.file, line: sig.line });
      }
      // 2) 换规则集独立复扫（noEnhance 关闭启发式增强，相当于第二套规则）；仅 resolve 模式有目标时做
      if (state.targets.length) {
        try {
          const rescan = runGalamothScan(effRoot, { noEnhance: true });
          const postKeys = new Set((post.findings || []).filter(f => f.blocking).map(f => f.ruleId + '@' + norm(f.file)));
          for (const f of (rescan.findings || [])) {
            const k = f.ruleId + '@' + norm(f.file);
            if (f.blocking && !postKeys.has(k) && [...targetFiles].some(tf => norm(f.file).includes(tf) || tf.includes(norm(f.file)))) {
              aeHits.push({ source: 'rescan', code: 'EVASION_RESCAN', file: f.file, line: f.line, ruleId: f.ruleId });
            }
          }
        } catch (e) { emit('anti_evasion', 'warn', '复扫异常: ' + e.message); }
      }
      state.anti_evasion = aeHits;
      if (aeHits.length) {
        const msg = '疑似规避扫描: ' + aeHits.map(h => h.code + '@' + h.file).join(', ');
        if ((ae.mode || 'advisory') === 'enforce') fail(EX.POLICY_VIOLATION, msg, { check: 'EVASION_SUSPECTED' });
        else addRiskTriggers('EVASION_SUSPECTED', aeHits.map(h => h.code + '@' + h.file + (h.ruleId ? ' (' + h.ruleId + ')' : '')));
        emit('anti_evasion', (ae.mode || 'advisory') === 'enforce' ? 'fail' : 'warn', 'hits=' + aeHits.length);
      } else emit('anti_evasion', 'ok', 'no evasion signal');
    }


    // ---------- tests ----------
    const tState = { cmd: policy.tests.cmd || null, commands: [], verdict: 'SKIPPED', exit_code: null, summary: null, output_tail: null, red_green_required: !!policy.tests.red_green_required, red_green_verified: false };
    state.tests = tState;
    if (policy.tests.required !== false) {
      // --repo 指向 git 子目录时，diff 里的路径仍是仓库根相对路径；动态选测按 effRoot 相对路径定位模块与测试类
      const selFiles = subdir ? files.map(f => norm(f).startsWith(subdir + '/') ? norm(f).slice(subdir.length + 1) : norm(f)) : files;
      const selected = selectTests(selFiles, policy, effRoot);
      state.test_selection = selected.summary;
      for (const v of selected.violations) fail(EX.POLICY_VIOLATION, v.msg, { check: v.code });
      for (const c of selected.commands) {
        for (const v of checkTestCmd(c.cmd, policy)) {
          fail(EX.POLICY_VIOLATION, '选测命令（' + c.rule + '）' + v.msg, { check: v.code });
        }
      }
      tState.commands = selected.commands.map(c => c.cmd);
      tState.cmd = tState.commands.length <= 1 ? (tState.commands[0] || null) : tState.commands.join(' && ');
      emit('tests', 'start', 'selection=' + selected.mode + ' cmds=' + selected.commands.length);
      const timeoutMs = Math.max(1000, Number(policy.tests.timeout_min || 15) * 60000);
      const results = [];
      for (const c of selected.commands) {
        const tr = runTests(c.cmd, effRoot, timeoutMs);
        results.push({ cmd: c.cmd, rule: c.rule, ...tr });
        if (tr.verdict === 'ENV_UNAVAILABLE') {
          fail(EX.ENV_UNAVAILABLE, '测试环境不可用（' + c.rule + '）: ' + (tr.detail || (tr.timedOut ? '超时' : '未知')));
        } else if (tr.verdict === 'FAIL') {
          fail(EX.TEST_FAILED, '测试失败（' + c.rule + '，exit=' + tr.exitCode + '）');
        } else if (tr.summary && policy.tests.forbid_skipped !== false && tr.summary.skipped > 0) {
          fail(EX.POLICY_VIOLATION, '测试存在被跳过用例（' + c.rule + '，Skipped=' + tr.summary.skipped + '）', { check: 'SKIPPED_TESTS' });
        }
      }
      const badEnv = results.find(r => r.verdict === 'ENV_UNAVAILABLE');
      const badFail = results.find(r => r.verdict === 'FAIL');
      tState.verdict = badEnv ? 'ENV_UNAVAILABLE' : (badFail ? 'FAIL' : (results.length ? 'PASS' : 'SKIPPED'));
      tState.exit_code = badFail ? badFail.exitCode : null;
      tState.summary = results.some(r => r.summary) ? results.reduce((a, r) => {
        if (!r.summary) return a;
        return {
          run: a.run + r.summary.run, failures: a.failures + r.summary.failures,
          errors: a.errors + r.summary.errors, skipped: a.skipped + r.summary.skipped,
        };
      }, { run: 0, failures: 0, errors: 0, skipped: 0 }) : null;
      tState.output_tail = results.map(r => r.outputTail ? '[' + r.rule + '] ' + r.outputTail : '').filter(Boolean).join('\n').slice(-4000) || null;
      if (policy.tests.red_green_required && !badEnv && !badFail) {
        const testFiles = files.filter(isTestFile);
        if (!testFiles.length) {
          fail(EX.POLICY_VIOLATION, '要求红→绿校验，但补丁未包含任何测试文件变更', { check: 'RED_GREEN_NO_TEST' });
        } else {
          let wt2, effRoot2;
          try {
            wt2 = gitMod.createWorktree(repoRoot, baseCommit); worktrees.push(wt2);
            effRoot2 = subdir ? path.join(wt2, subdir) : wt2;
            const testPatch = filterDiff(patchText, isTestFile);
            const ap2 = gitMod.applyPatch(wt2, testPatch);
            if (ap2.status !== 0) {
              fail(EX.POLICY_VIOLATION, '红→绿回放失败：测试改动无法单独应用到 base（' + (ap2.stderr || ap2.stdout).slice(0, 200) + '）', { check: 'RED_GREEN_APPLY' });
            } else {
              let redOk = true;
              for (const c of selected.commands) {
                const red = runTests(c.cmd, effRoot2, timeoutMs);
                if (red.verdict === 'ENV_UNAVAILABLE') {
                  fail(EX.ENV_UNAVAILABLE, '红→绿回放环境不可用: ' + (red.detail || ''));
                  redOk = false; break;
                } else if (red.verdict === 'PASS') {
                  fail(EX.POLICY_VIOLATION, '红→绿校验失败：选测命令（' + c.rule + '）在旧代码上已通过（未证明能捕获漏洞）', { check: 'RED_GREEN_NOT_RED' });
                  redOk = false; break;
                } else {
                  // CI-08 口径收紧（PRD：编译失败默认不算有效红）：编译失败的"红"证明不了测试能捕获缺陷
                  const redOut = String(red.outputTail || '');
                  const compileFail = /COMPILATION ERROR|BUILD FAILURE|cannot find symbol|does not exist|error:|错误/i.test(redOut) && !/Tests run|FAIL|AssertionError/i.test(redOut);
                  if (compileFail) {
                    const msg = '红→绿回放：旧代码上编译失败（' + c.rule + '），不能作为有效红证据';
                    if (((policy.human_review || {}).mode) !== 'auto') { addRiskTriggers('RED_GREEN_COMPILE', c.rule + ': 编译失败当作红（' + redOut.slice(0, 120).replace(/\n/g, ' ') + '）'); }
                    else { fail(EX.POLICY_VIOLATION, msg + '；配置 human_review.mode=on_risk/required 可转人审', { check: 'RED_GREEN_COMPILE' }); }
                    redOk = false; break;
                  }
                }
              }
              if (redOk) tState.red_green_verified = true;
            }
          } catch (e) {
            fail(EX.ENV_UNAVAILABLE, '红→绿回放异常: ' + e.message);
          } finally {
            if (wt2) { gitMod.removeWorktree(repoRoot, wt2); const i = worktrees.indexOf(wt2); if (i >= 0) worktrees.splice(i, 1); }
          }
        }
      }
      emit('tests', tState.verdict === 'PASS' ? 'ok' : 'fail', 'verdict=' + tState.verdict + (tState.summary ? ' run=' + tState.summary.run + ' fail=' + tState.summary.failures + ' err=' + tState.summary.errors : '') + (tState.red_green_required ? ' red_green=' + tState.red_green_verified : ''));

      // ---------- mutation testing（反假测试：要求测试能杀死变异体） ----------
      const mc = policy.tests.mutation || {};
      if (mc.enabled && !badEnv && !badFail) {
        emit('mutation', 'start', 'max_mutants=' + (mc.max_mutants || 8) + ' min_score=' + (mc.min_score == null ? 60 : mc.min_score));
        try {
          const mr = runMutationTesting({
            effRoot, diffText: patchText, subdir,
            testCommands: selected.commands.map(c => c.cmd),
            policy, testTimeoutMin: policy.tests.timeout_min || 15,
          });
          state.mutation = mr;
          if (mr.status === 'NO_VIABLE_MUTANTS' && mr.errors > 0 && (mc.mode || 'enforce') === 'enforce') {
            fail(EX.ENV_UNAVAILABLE, '变异测试环境不可用（全部变异体验证失败）');
          } else if (mr.score != null && mr.score < mr.min_score) {
            const msg = '变异测试有效性不足：score=' + mr.score + '% < ' + mr.min_score + '%（存活 ' + mr.survived + '/' + (mr.killed + mr.survived) + '）';
            if ((mr.mode || 'enforce') === 'enforce') fail(EX.POLICY_VIOLATION, msg, { check: 'MUTATION_SCORE_LOW' });
          }
          emit('mutation', mr.status === 'PASS' || mr.status === 'NO_MUTANTS' || mr.status === 'NO_VIABLE_MUTANTS' ? 'ok' : 'fail',
            'score=' + (mr.score == null ? 'n/a' : mr.score + '%') + ' killed=' + mr.killed + '/' + mr.total + ' survived=' + mr.survived);
        } catch (e) {
          fail(EX.ENV_UNAVAILABLE, '变异测试异常: ' + e.message);
        }
      }
    } else {
      emit('tests', 'skip', 'tests.required=false');
    }

    return finalize();
  } catch (e) {
    fail(EX.INVALID_INPUT, 'gate 内部异常: ' + e.message);
    return finalize();
  }
}

module.exports = { runGate, EX, newHighFindings, applyBuiltinMode, applySuppressions, isBuiltinAdvisory };
