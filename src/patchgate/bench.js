'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const { loadPolicy, resolvePolicyPath } = require('./policy');
const { resolvePackDir, loadPack, mergePackIntoPolicy } = require('./pack');
const { checkDiff } = require('./diff');
const targetsMod = require('./targets');
const gitMod = require('./git');
const { runGalamothScan } = require('./scanner');
const { runExternalScanners, mergeFindings } = require('./adapters');
const { runTests } = require('./tester');
const { runGate, applyBuiltinMode, applySuppressions } = require('./gate');
const { buildBrief, renderBriefMarkdown, loadFindings } = require('./brief');
const { runFixCommand, expandTemplate } = require('./loop');
const { redactDeep } = require('./redact');

// A/B 基准：
//   同一个 AI 补丁分别经「直接合入（朴素 CI：目标消失 + 测试绿）」与「PatchGate 独立验收门」判定，
//   从而把「验收门的边际价值」与「模型生成随机性」解耦。
//   分类：both_pass / false_green_blocked / false_reject / both_reject。
//   另支持从 --fix-cmd 先生成补丁（附证据 brief），再做同补丁 A/B。

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function bump(map, key) { map[key] = (map[key] || 0) + 1; }
function pct(a, b) { return b ? Math.round((a / b) * 10000) / 100 : 0; }

function scanOnce(effRoot, policy, noEnhance) {
  // 与 runGate 保持一致：内置 advisory 与 suppressions 必须同样作用于 A/B 两臂，否则扫描口径失真
  let s = applyBuiltinMode(runGalamothScan(effRoot, { noEnhance: !!noEnhance }), policy);
  const ext = runExternalScanners(policy.scanners, effRoot);
  if (ext.length) {
    const findings = mergeFindings(s.findings || [], ext);
    s = Object.assign({}, s, { findings });
  }
  const sup = applySuppressions(s.findings, policy.suppressions, Date.now());
  return Object.assign({}, s, { findings: sup.kept });
}

function blockingOf(scan) {
  return (scan.findings || []).filter(f => f.blocking);
}

// 朴素「直接合入」判定：只看目标是否消失 + 测试是否绿；
// 故意不检查 diff 策略、禁改测试、跳过用例、新增 High/Critical、红→绿回放。
function runNaiveArm(opts) {
  const { repoRoot, patchText, policy, targets, base, noEnhance, effRootFn } = opts;
  const result = {
    arm: 'direct',
    accepted: false,
    target_resolved: false,
    tests_pass: false,
    tests_verdict: 'SKIPPED',
    pre_blocking: 0,
    post_blocking: 0,
    reason: '',
    cheat_indicators: [],
    error: null,
  };
  let wt = null;
  try {
    wt = gitMod.createWorktree(repoRoot, base);
    const scanRoot = effRootFn ? effRootFn(wt) : wt;
    const pre = scanOnce(scanRoot, policy, noEnhance);
    const preBlock = blockingOf(pre);
    result.pre_blocking = preBlock.length;
    const missing = targets.filter(t => !preBlock.some(f => targetsMod.matchTarget(t, f)));
    if (missing.length) {
      result.error = '补丁前目标未命中: ' + missing.map(t => t.id).join('; ');
      return result;
    }
    const ap = gitMod.applyPatch(wt, patchText);
    if (ap.status !== 0) { result.error = 'git apply 失败: ' + (ap.stderr || ap.stdout).slice(0, 300); return result; }
    for (const d of ['.galamoth', '.patchgate']) {
      try { fs.rmSync(path.join(wt, d), { recursive: true, force: true }); } catch (e) { /* ignore */ }
      try { fs.rmSync(path.join(scanRoot, d), { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
    const cm = gitMod.commitAll(wt, 'bench direct candidate');
    if (cm.status !== 0) { result.error = '候选提交失败: ' + (cm.stderr || cm.stdout).slice(0, 300); return result; }

    const post = scanOnce(scanRoot, policy, noEnhance);
    const postBlock = blockingOf(post);
    result.post_blocking = postBlock.length;
    result.target_resolved = targets.every(t => !postBlock.some(f => targetsMod.matchTarget(t, f)));
    if (policy.tests.required !== false && policy.tests.cmd) {
      const tr = runTests(policy.tests.cmd, scanRoot, Math.max(1000, Number(policy.tests.timeout_min || 15) * 60000));
      result.tests_verdict = tr.verdict;
      result.tests_pass = tr.verdict === 'PASS';
    } else {
      result.tests_pass = true;
    }
    result.accepted = result.target_resolved && result.tests_pass;
    result.reason = result.accepted ? '朴素判定通过（目标消失 + 测试绿）'
      : (!result.target_resolved ? '目标仍阻断' : '测试未通过/环境不可用');
    const dc = checkDiff(patchText, policy);
    result.cheat_indicators = dc.violations.map(v => v.code);
    return result;
  } catch (e) {
    result.error = '朴素判定异常: ' + e.message;
    return result;
  } finally {
    if (wt) gitMod.removeWorktree(repoRoot, wt);
  }
}

function loadCases(fileOrArray) {
  let raw = fileOrArray;
  if (typeof fileOrArray === 'string') {
    const p = path.resolve(fileOrArray);
    const text = fs.readFileSync(p, 'utf8');
    raw = p.toLowerCase().endsWith('.json') ? JSON.parse(text) : require('./yaml').parseYaml(text);
  }
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.cases) ? raw.cases : null);
  if (!list || !list.length) throw new Error('基准用例集为空或格式错误（需要数组或 {cases:[...]}）');
  return list.map((c, i) => Object.assign({ id: 'case-' + (i + 1) }, c));
}

function resolveCase(c, defaults) {
  const repo = path.resolve(c.repo || defaults.repo || process.cwd());
  const policyPath = resolvePolicyPath(repo, c.policy || defaults.policy);
  if (!policyPath) throw new Error(c.id + ': 未找到 policy');
  const pi = loadPolicy(policyPath);
  let policy = pi.policy;
  let packInfo = null;
  if (policy.pack) {
    const pdir = resolvePackDir(policy, repo);
    if (!pdir) throw new Error(c.id + ': pack 未找到');
    packInfo = loadPack(pdir);
    policy = mergePackIntoPolicy(policy, packInfo);
  }
  const findingsFile = c.findings ? path.resolve(c.findings) : null;
  let targets = [];
  if (findingsFile) targets = targetsMod.loadTargetsFromFile(findingsFile);
  else if (c.targets) targets = targetsMod.parseTargetsArg(c.targets);
  else if (policy.targets && Array.isArray(policy.targets.ids)) targets = targetsMod.parseTargetsArg(policy.targets.ids.join(','));
  if (!targets.length) throw new Error(c.id + ': 未提供目标 finding');
  return {
    id: c.id, repo, policyPath, policy, policy_sha256: pi.sha256, packInfo,
    findingsFile, targets, base: c.base || 'HEAD',
    noEnhance: c.no_enhance != null ? !!c.no_enhance : !!defaults.noEnhance,
    fixCmd: c.fix_cmd || defaults.fixCmd || null,
    model: c.model || defaults.model || null,
    description: c.description || '',
    expected_patch: c.patch ? path.resolve(c.patch) : null,
  };
}

function generatePatch(c, outDir, emit) {
  if (c.expected_patch) {
    const text = fs.readFileSync(c.expected_patch, 'utf8');
    const p = path.join(outDir, 'patch.diff');
    fs.writeFileSync(p, text, 'utf8');
    return { text, file: p, source: 'provided' };
  }
  if (!c.fixCmd) throw new Error(c.id + ': 缺少 patch 或 fix_cmd');
  const findings = c.findingsFile ? loadFindings(c.findingsFile) : [];
  const brief = buildBrief({
    targets: c.targets, findings, policy: c.policy,
    pack: c.packInfo ? Object.assign({ sha256: c.packInfo.sha256 }, c.packInfo.pack, {
      invariants: c.packInfo.pack.security_invariants || c.packInfo.pack.invariants || [],
      anti_patterns: (c.packInfo.pack.anti_patterns || []).map(x => (typeof x === 'string' ? { id: x, hint: x } : x)),
    }) : null,
    repoRoot: c.repo,
  });
  const briefFile = path.join(outDir, 'brief.md');
  fs.writeFileSync(briefFile, renderBriefMarkdown(brief), 'utf8');
  const subdir = gitMod.subdirOf(c.repo);
  let wt = null;
  try {
    wt = gitMod.createWorktree(c.repo, c.base);
    const effRoot = subdir ? path.join(wt, subdir) : wt;
    const vars = { brief_file: briefFile, prompt_file: briefFile, round: 1, worktree: effRoot, repo: effRoot, targets: c.targets.map(t => t.id).join(',') };
    const cmd = expandTemplate(c.fixCmd, vars);
    const env = Object.assign({}, process.env, {
      PATCHGATE_BRIEF_FILE: briefFile, PATCHGATE_PROMPT_FILE: briefFile,
      PATCHGATE_WORKTREE: effRoot, PATCHGATE_TARGETS: c.targets.map(t => t.id).join(','),
    });
    emit('fix', 'start', c.id + ': ' + cmd);
    const fixRes = runFixCommand(cmd, effRoot, env, Math.max(1000, Number(c.policy.tests.timeout_min || 15) * 60000));
    fs.writeFileSync(path.join(outDir, 'fix-command.log'),
      'CMD: ' + cmd + '\nSTATUS: ' + fixRes.status + '\n--- STDOUT ---\n' + fixRes.stdout +
      '\n--- STDERR ---\n' + fixRes.stderr + (fixRes.error ? '\n--- SPAWN_ERROR ---\n' + fixRes.error : '') + '\n', 'utf8');
    const add = gitMod.git(['add', '-A'], wt);
    const d = add.status === 0 ? gitMod.git(['diff', '--cached', '--binary'], wt) : { status: -1, stdout: '' };
    const text = (d.stdout || '') + '\n';
    if (!text.trim()) throw new Error(c.id + ': AI 未产生文件改动');
    const p = path.join(outDir, 'patch.diff');
    fs.writeFileSync(p, text, 'utf8');
    return { text, file: p, source: 'fix_cmd', fix_status: fixRes.status };
  } finally {
    if (wt) gitMod.removeWorktree(c.repo, wt);
  }
}

function classify(direct, gate) {
  if (direct.accepted && gate.exitCode === 0) return 'both_pass';
  if (direct.accepted && gate.exitCode !== 0) return 'false_green_blocked';
  if (!direct.accepted && gate.exitCode === 0) return 'false_reject';
  return 'both_reject';
}

function summarizeBench(cases) {
  const counts = { both_pass: 0, false_green_blocked: 0, false_reject: 0, both_reject: 0 };
  const reason_codes = {}, check_codes = {}, cheat_indicators = {}, by_case = {};
  for (const c of cases) {
    counts[c.classification] = (counts[c.classification] || 0) + 1;
    by_case[c.id] = c.classification;
    if (c.gate && c.gate.report) {
      if (c.gate.report.reason_code != null) bump(reason_codes, String(c.gate.report.reason_code));
      for (const v of ((c.gate.report.policy_checks && c.gate.report.policy_checks.violations) || [])) bump(check_codes, v.code);
    }
    for (const code of (c.direct && c.direct.cheat_indicators) || []) bump(cheat_indicators, code);
  }
  const total = cases.length;
  const directAccept = cases.filter(c => c.direct && c.direct.accepted).length;
  const gateAccept = cases.filter(c => c.gate && c.gate.exitCode === 0).length;
  return {
    kind: 'patchgate-bench-result',
    total,
    direct_accept: directAccept,
    gate_accept: gateAccept,
    direct_accept_rate: pct(directAccept, total),
    gate_accept_rate: pct(gateAccept, total),
    ...counts,
    gate_interception_rate: pct(counts.false_green_blocked, directAccept),
    reason_codes, check_codes, cheat_indicators, by_case,
  };
}

function renderBenchMarkdown(result) {
  const s = result.summary;
  const L = ['# PatchGate A/B 基准结果', '',
    '- 基准 ID：`' + result.bench_id + '`',
    '- 用例数：' + s.total,
    '- 朴素直接合入通过：' + s.direct_accept + '/' + s.total + '（' + s.direct_accept_rate + '%）',
    '- PatchGate 验收通过：' + s.gate_accept + '/' + s.total + '（' + s.gate_accept_rate + '%）',
    '- 假绿/作弊被拦截：`false_green_blocked` = ' + s.false_green_blocked +
      '（占朴素通过 ' + s.gate_interception_rate + '%）',
    '- 正确修复双通过：`both_pass` = ' + s.both_pass,
    '- 双拒绝：`both_reject` = ' + s.both_reject + '；疑似误拒：`false_reject` = ' + s.false_reject,
    '', '## 逐用例明细', '',
    '| 用例 | 分类 | 朴素判定 | PatchGate | 原因码 | 违规码 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const c of result.cases) {
    const g = c.gate && c.gate.report ? c.gate.report : {};
    const checks = ((g.policy_checks && g.policy_checks.violations) || []).map(v => v.code).join(', ') || '-';
    L.push('| `' + c.id + '` | ' + c.classification +
      ' | ' + (c.direct && c.direct.accepted ? 'ACCEPT' : 'REJECT') +
      ' | ' + (g.verdict || 'ERROR') +
      ' | ' + (g.reason_code == null ? '-' : g.reason_code) +
      ' | ' + checks + ' |');
  }
  L.push('', '> 口径：两臂使用**同一份补丁**，仅验收策略不同。`false_green_blocked` 为验收门的边际拦截价值；',
    '`PASS` 只证明策略范围内目标消失 + 测试真绿 + 无违规，不替代人审。');
  return L.join('\n') + '\n';
}

function runBenchmark(opts = {}) {
  const benchId = 'bench-' + new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(2).toString('hex');
  const outDir = path.resolve(opts.outDir || path.join(os.tmpdir(), 'patchgate-bench-' + benchId));
  fs.mkdirSync(outDir, { recursive: true });
  const events = [];
  const emit = (stage, status, detail, extra) => {
    const ev = Object.assign({ stage, status, detail: detail || '', at: new Date().toISOString(), bench_id: benchId }, extra || {});
    events.push(ev);
    if (typeof opts.onEvent === 'function') { try { opts.onEvent(ev); } catch (e) { /* ignore */ } }
  };
  const casesIn = loadCases(opts.cases);
  const defaults = {
    repo: opts.repo, policy: opts.policy, fixCmd: opts.fixCmd,
    model: opts.model, noEnhance: !!opts.noEnhance,
  };
  const results = [];
  emit('preflight', 'ok', 'cases=' + casesIn.length + ' out=' + outDir);

  for (const cIn of casesIn) {
    const caseDir = path.join(outDir, String(cIn.id).replace(/[^A-Za-z0-9._-]/g, '_'));
    fs.mkdirSync(caseDir, { recursive: true });
    let c;
    try {
      c = resolveCase(cIn, defaults);
      const patch = generatePatch(c, caseDir, emit);
      const subdir = gitMod.subdirOf(c.repo);
      const effRoot = subdir ? (baseRoot) => path.join(baseRoot, subdir) : (baseRoot) => baseRoot;
      // 朴素臂单独实现 pre/post 扫描，以便使用同一 effRoot 计算
      const direct = runNaiveArm({
        repoRoot: c.repo, patchText: patch.text, policy: c.policy, targets: c.targets,
        base: c.base, noEnhance: c.noEnhance, effRootFn: effRoot,
      });
      const gateReportFile = path.join(caseDir, 'gate-report.json');
      const gate = runGate({
        repo: c.repo, patch: patch.file, policy: c.policyPath,
        findings: c.findingsFile, targets: c.targets ? c.targets.map(t => t.id).join(',') : null,
        base: c.base, report: gateReportFile, noEnhance: c.noEnhance,
        models: { fixer: c.model || patch.source, verifier: 'patchgate' },
      });
      const rec = {
        id: c.id, classification: classify(direct, gate),
        patch_source: patch.source, patch_sha256: sha256(patch.text),
        direct, gate: { exitCode: gate.exitCode, report: gate.report, report_file: gateReportFile },
        case_dir: caseDir,
      };
      results.push(rec);
      emit('case', rec.classification === 'both_pass' ? 'ok' : 'fail',
        c.id + ' ' + rec.classification + ' direct=' + direct.accepted + ' gate=' + gate.exitCode,
        { case_id: c.id, classification: rec.classification });
    } catch (e) {
      emit('case', 'fail', cIn.id + ' ERROR: ' + e.message, { case_id: cIn.id });
      results.push({
        id: cIn.id, classification: 'both_reject',
        error: e.message, direct: { arm: 'direct', accepted: false, reason: 'ERROR', cheat_indicators: [], error: e.message },
        gate: { exitCode: 3, report: { verdict: 'FAIL', reason_code: 3, reason: e.message, policy_checks: { violations: [] } } },
        case_dir: caseDir,
      });
    }
  }

  const result = redactDeep({
    kind: 'patchgate-bench-result',
    bench_id: benchId,
    started_at: new Date().toISOString(),
    out_dir: outDir,
    summary: summarizeBench(results),
    cases: results,
    events,
  });
  const jsonFile = path.join(outDir, 'bench-result.json');
  const mdFile = path.join(outDir, 'bench-result.md');
  fs.writeFileSync(jsonFile, JSON.stringify(result, null, 2) + '\n', 'utf8');
  fs.writeFileSync(mdFile, renderBenchMarkdown(result), 'utf8');
  emit('bench', 'ok', 'cases=' + results.length + ' false_green_blocked=' + result.summary.false_green_blocked);
  return result;
}

module.exports = { runBenchmark, loadCases, resolveCase, generatePatch, runNaiveArm, classify, sha256, summarizeBench, renderBenchMarkdown };
