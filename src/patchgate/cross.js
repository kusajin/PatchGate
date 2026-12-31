'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const { parseYaml } = require('./yaml');
const { loadPolicy, validateModelsConstraints } = require('./policy');
const { runGate } = require('./gate');
const { appendLedger } = require('./ledger');
const { redactDeep, redactString } = require('./redact');
const { expandTemplate, runFixCommand } = require('./loop');
const { loadCases, resolveCase, generatePatch, runNaiveArm, classify, sha256 } = require('./bench');
const gitMod = require('./git');
const { buildBrief, renderBriefMarkdown, loadFindings } = require('./brief');

// 多模型交叉验证：
//   多个 fixer 模型在各自隔离 worktree 中生成候选补丁 → 同一确定性 PatchGate 验收门独立判定
//   → 可选独立 verifier 模型对「已通过门禁」的候选做复核（只可追加否决，绝不可把门禁 FAIL 翻绿）
//   → 输出模型 × 用例矩阵、补丁共识与置信度、脱敏 JSON/Markdown 报告。
//
// 核心不变量：
//   1. 同一补丁不因 fixer 来源/模型标签不同而改变确定性验收结论（FR-09 AC）。
//   2. verifier 与 fixer 同模型时不视为独立交叉验证（same_model_self_verify）。
//   3. verifier 命令缺失、超时、不可解析均 fail-closed 为 REJECT。
//   4. 策略 models 约束只对显式提供的模型生效；模型信息缺失不阻断基础 run。

function pct(a, b) { return b ? Math.round((a / b) * 10000) / 100 : 0; }
function bump(map, key) { map[key] = (map[key] || 0) + 1; }

function loadSpec(fileOrObj) {
  if (typeof fileOrObj !== 'string') return fileOrObj;
  const p = path.resolve(fileOrObj);
  const text = fs.readFileSync(p, 'utf8');
  const raw = p.toLowerCase().endsWith('.json') ? JSON.parse(text) : parseYaml(text);
  return Object.assign({}, raw, { spec_file: p });
}

function normalizePatch(text) {
  return String(text || '').replace(/\r\n/g, '\n').split('\n').map(l => l.replace(/[ \t]+$/, '')).join('\n').replace(/\n+$/, '');
}

function parseVerifierDecision(res) {
  const out = String(res.stdout || '');
  const m = out.match(/\{[^{}]*"verdict"\s*:\s*"(APPROVE|REJECT|PASS|FAIL)"[^{}]*\}/i);
  if (m) {
    try {
      const j = JSON.parse(m[0]);
      const v = String(j.verdict || '').toUpperCase();
      if (v === 'APPROVE' || v === 'PASS') return { decision: 'APPROVE', reason: j.reason || 'verifier JSON 判定 APPROVE' };
      if (v === 'REJECT' || v === 'FAIL') return { decision: 'REJECT', reason: j.reason || 'verifier JSON 判定 REJECT' };
    } catch (e) { /* 回退到退出码 */ }
  }
  if (res.timedOut || res.error) return { decision: 'REJECT', reason: 'VERIFIER_UNAVAILABLE: ' + (res.error || '超时'), unavailable: true };
  return res.status === 0
    ? { decision: 'APPROVE', reason: 'verifier exit=0' }
    : { decision: 'REJECT', reason: 'verifier exit=' + res.status };
}

function runVerifier(opts) {
  const { vSpec, caseId, modelId, patchFile, reportFile, worktree, briefFile, targets, outDir, timeoutMs } = opts;
  const base = {
    model_id: String(vSpec.id || 'external-verifier'),
    cmd: String(vSpec.cmd || ''),
    decision: 'REJECT', reason: '', unavailable: false, exit_code: null, output_tail: null,
    same_model_self_verify: false,
  };
  if (!base.cmd) { base.reason = 'VERIFIER_UNAVAILABLE: 未配置 verifier.cmd'; base.unavailable = true; return base; }
  const sameModel = base.model_id === String(modelId);
  base.same_model_self_verify = sameModel;
  const vars = {
    patch_file: patchFile, report_file: reportFile, worktree,
    brief_file: briefFile || '', targets: targets || '',
    case_id: caseId, model_id: modelId, out_dir: outDir, verifier_model: base.model_id,
  };
  const cmd = expandTemplate(vSpec.cmd, vars);
  const env = Object.assign({}, process.env, {
    PATCHGATE_CASE_ID: caseId, PATCHGATE_FIXER_MODEL: modelId,
    PATCHGATE_VERIFIER_MODEL: base.model_id, PATCHGATE_PATCH_FILE: patchFile,
    PATCHGATE_REPORT_FILE: reportFile,
  });
  let res;
  try {
    res = runFixCommand(cmd, worktree, env, timeoutMs);
  } catch (e) {
    base.reason = 'VERIFIER_UNAVAILABLE: ' + e.message; base.unavailable = true; return base;
  }
  base.exit_code = res.status;
  base.output_tail = res.stdout ? redactString(res.stdout).slice(-1000) : null;
  const d = parseVerifierDecision(res);
  base.decision = d.decision;
  base.reason = d.reason;
  base.unavailable = !!d.unavailable;
  return base;
}

function renderCrossMarkdown(result) {
  const s = result.summary;
  const L = ['# PatchGate 多模型交叉验证结果', '',
    '- 交叉 ID：`' + result.cross_id + '`',
    '- 生成时间：' + result.started_at,
    '- Fixer 模型：' + result.models.map(m => '`' + m.id + '`').join('、'),
    '- 独立 Verifier：' + (result.verifier ? '`' + result.verifier.id + '`' : '（未配置；仅确定性验收）'),
    '- 策略约束：require_cross_model=' + !!result.policy_models.require_cross_model +
      '，require_strong_verifier=' + !!result.policy_models.require_strong_verifier +
      '，fixer_allowlist=' + JSON.stringify(result.policy_models.fixer_allowlist || []) +
      '，verifier_allowlist=' + JSON.stringify(result.policy_models.verifier_allowlist || []),
    '', '## 总览', '',
    '| 指标 | 值 |',
    '| --- | --- |',
  ];
  L.push('| 用例 / 变体 | ' + s.cases + ' / ' + s.variants + ' |');
  L.push('| 确定性门禁通过 | ' + s.gate_pass + '（' + s.gate_pass_rate + '%） |');
  L.push('| 独立 verifier 复核 | APPROVE ' + s.verifier_approve + ' / REJECT ' + s.verifier_reject + ' |');
  L.push('| 最终通过用例 | ' + s.cases_pass + '/' + s.cases + '（' + s.cases_pass_rate + '%） |');
  L.push('| 全模型一致用例 | ' + s.full_agreement_cases + '；分歧用例 ' + s.disagreement_cases + ' |');
  L.push('| 多模型通过 / 补丁共识 / 单模型通过 | ' + s.multi_model_pass_cases + ' / ' + s.consensus_patch_cases + ' / ' + s.single_model_pass_cases + ' |');
  L.push('| 同模型自证标记 | ' + s.same_model_self_verify_count + ' |');
  L.push('| 假绿拦截（false_green_blocked） | ' + s.false_green_blocked + ' |');
  L.push('', '## 按模型', '',
    '| 模型 | 变体 | 门禁通过 | verifier APPROVE | verifier REJECT | 最终通过 |',
    '| --- | --- | --- | --- | --- | --- |');
  for (const m of result.models) {
    const x = s.by_model[m.id] || {};
    L.push('| `' + m.id + '` | ' + (x.variants || 0) + ' | ' + (x.gate_pass || 0) + ' | ' +
      (x.verifier_approve || 0) + ' | ' + (x.verifier_reject || 0) + ' | ' + (x.final_pass || 0) + ' |');
  }
  L.push('', '## 逐用例 × 模型矩阵', '');
  for (const c of result.cases) {
    L.push('### `' + c.id + '` — ' + (c.verdict === 'PASS' ? '✅ PASS' : '❌ FAIL') +
      '（置信度：' + c.confidence + '；一致性：' + c.agreement + '）');
    if (c.error) L.push('- 错误：' + c.error);
    L.push('', '| 模型 | 分类 | 确定性门禁 | 原因码 | 补丁指纹 | 独立 verifier | 最终 |',
      '| --- | --- | --- | --- | --- | --- | --- |');
    for (const v of c.variants) {
      const ver = v.verifier ? ((v.verifier.decision === 'APPROVE' ? 'APPROVE' : 'REJECT') +
        (v.verifier.same_model_self_verify ? '（同模型自证）' : '')) : '-';
      const gateCode = v.gate && v.gate.report && v.gate.report.reason_code != null ? v.gate.report.reason_code : '-';
      const finalCode = v.final_reason_code != null ? v.final_reason_code : gateCode;
      L.push('| `' + v.model_id + '` | ' + v.classification + ' | ' +
        (v.gate && v.gate.report ? v.gate.report.verdict : 'ERROR') +
        ' | ' + (finalCode !== gateCode ? finalCode + '（门禁 ' + gateCode + '）' : finalCode) +
        ' | ' + (v.patch_fingerprint || '-').slice(0, 12) + ' | ' + ver + ' | ' + v.final_verdict +
        (v.final_violations && v.final_violations.length ? ' (' + v.final_violations[0].code + ')' : '') + ' |');
    }
    L.push('');
  }
  L.push('## 口径与诚实声明', '',
    '- 所有候选补丁均由**同一确定性 PatchGate 门禁**判定；模型标签不改变验收逻辑（FR-09 AC）。',
    '- 独立 verifier 只能对「门禁已通过」的候选追加否决（REJECT / 超时 / 异常均 fail-closed），**不能把门禁 FAIL 翻成 PASS**。',
    '- 补丁共识 = ≥2 个不同 fixer 模型产出归一化后完全一致的补丁指纹；`cross_verified` 要求独立 verifier APPROVE 且非同模型自证。',
    '- 交叉通过降低同模型自证偏差，**不替代人审**；样本量小时置信度仅作相对参考。');
  return L.join('\n') + '\n';
}

function runCross(opts = {}) {
  const crossId = 'cross-' + new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(2).toString('hex');
  const outDir = path.resolve(opts.outDir || path.join(os.tmpdir(), 'patchgate-cross-' + crossId));
  fs.mkdirSync(outDir, { recursive: true });
  const events = [];
  const emit = (stage, status, detail, extra) => {
    const ev = Object.assign({ stage, status, detail: detail || '', at: new Date().toISOString(), cross_id: crossId }, extra || {});
    events.push(ev);
    if (typeof opts.onEvent === 'function') { try { opts.onEvent(ev); } catch (e) { /* ignore */ } }
  };

  const result = {
    kind: 'patchgate-cross-result',
    cross_id: crossId,
    started_at: new Date().toISOString(),
    out_dir: outDir,
    spec_file: null,
    models: [],
    verifier: null,
    policy_models: {},
    ledger: opts.ledger ? path.resolve(opts.ledger) : null,
    cases: [],
    summary: null,
    events,
    errors: [],
  };

  let spec;
  try {
    spec = loadSpec(opts.spec);
  } catch (e) {
    result.errors.push('spec 加载失败: ' + e.message);
    emit('preflight', 'fail', result.errors[0]);
    return finalize(result, emit);
  }
  result.spec_file = spec.spec_file || null;
  const models = Array.isArray(spec.models) ? spec.models : [];
  const verifier = spec.verifier || null;
  result.models = models.map(m => ({ id: String(m.id || ''), fix_cmd: String(m.fix_cmd || '') }));
  result.verifier = verifier ? { id: String(verifier.id || ''), cmd: String(verifier.cmd || '') } : null;

  if (result.models.length < 2) result.errors.push('交叉验证至少需要 2 个 fixer 模型');
  if (result.models.some(m => !m.id || !m.fix_cmd)) result.errors.push('每个 fixer 模型必须提供 id 与 fix_cmd');
  if (new Set(result.models.map(m => m.id)).size !== result.models.length) result.errors.push('fixer 模型 id 必须唯一');
  if (result.verifier && !result.verifier.id) result.errors.push('verifier 必须提供 id');
  let casesIn;
  try { casesIn = loadCases(spec.cases || spec); } catch (e) { result.errors.push(e.message); }
  if (result.errors.length) { emit('preflight', 'fail', result.errors.join('; ')); return finalize(result, emit); }

  const defaults = {
    repo: spec.repo || opts.repo || process.cwd(),
    policy: spec.policy || opts.policy || null,
    noEnhance: spec.no_enhance != null ? !!spec.no_enhance : !!opts.noEnhance,
    base: spec.base || 'HEAD',
  };
  const timeoutMs = Math.max(1000, Number(opts.timeoutMin || 15) * 60000);
  const ledgerKey = opts.ledgerKey || process.env.PATCHGATE_LEDGER_KEY || null;

  // 取第一个用例解析出的策略作为交叉验证模型约束（允许多用例不同策略时逐用例校验）
  let policyCache = new Map();
  function getCasePolicy(c) {
    const pi = loadPolicy(c.policyPath);
    if (!policyCache.has(pi.sha256)) policyCache.set(pi.sha256, pi.policy);
    return policyCache.get(pi.sha256);
  }

  let policyErrors = [];
  try {
    const probe = resolveCase(Object.assign({}, casesIn[0], {
      fix_cmd: models[0].fix_cmd, model: models[0].id,
    }), defaults);
    result.policy_models = getCasePolicy(probe).models || {};
    policyErrors = validateModelsConstraints(getCasePolicy(probe), {
      fixers: result.models.map(m => m.id),
      verifier: result.verifier ? result.verifier.id : null,
    });
  } catch (e) { policyErrors.push('策略解析失败: ' + e.message); }
  if (policyErrors.length) { result.errors.push(...policyErrors); emit('policy', 'fail', policyErrors.join('; ')); return finalize(result, emit); }

  emit('preflight', 'ok', 'cases=' + casesIn.length + ' models=' + result.models.length + ' verifier=' + (result.verifier ? result.verifier.id : 'none'));

  for (const cIn of casesIn) {
    const caseDir = path.join(outDir, String(cIn.id).replace(/[^A-Za-z0-9._-]/g, '_'));
    fs.mkdirSync(caseDir, { recursive: true });
    const rec = { id: cIn.id, description: cIn.description || '', targets: [], verdict: 'FAIL', confidence: 'none', agreement: 'unknown', variants: [], error: null };
    try {
      const c0 = resolveCase(Object.assign({}, cIn, { fix_cmd: models[0].fix_cmd, model: models[0].id }), defaults);
      rec.targets = c0.targets.map(t => t.id);
      const pErrors = validateModelsConstraints(getCasePolicy(c0), {
        fixers: result.models.map(m => m.id),
        verifier: result.verifier ? result.verifier.id : null,
      });
      if (pErrors.length) throw new Error('策略模型约束不满足: ' + pErrors.join('; '));

      const subdir = gitMod.subdirOf(c0.repo);
      const effRootFn = subdir ? (baseRoot) => path.join(baseRoot, subdir) : (baseRoot) => baseRoot;
      const briefFile = path.join(caseDir, 'brief.md');
      try {
        const brief = buildBrief({
          targets: c0.targets,
          findings: c0.findingsFile ? loadFindings(c0.findingsFile) : [],
          policy: c0.policy,
          pack: c0.packInfo ? Object.assign({ sha256: c0.packInfo.sha256 }, c0.packInfo.pack, {
            invariants: c0.packInfo.pack.security_invariants || c0.packInfo.pack.invariants || [],
            anti_patterns: (c0.packInfo.pack.anti_patterns || []).map(x => (typeof x === 'string' ? { id: x, hint: x } : x)),
          }) : null,
          repoRoot: c0.repo,
        });
        fs.writeFileSync(briefFile, renderBriefMarkdown(brief), 'utf8');
      } catch (e) { /* brief 仅用于 verifier 模板，可选 */ }

      for (let i = 0; i < models.length; i++) {
        const m = models[i];
        const vDir = path.join(caseDir, 'model-' + String(i + 1) + '-' + String(m.id).replace(/[^A-Za-z0-9._-]/g, '_'));
        fs.mkdirSync(vDir, { recursive: true });
        const c = resolveCase(Object.assign({}, cIn, { fix_cmd: m.fix_cmd, model: m.id }), defaults);
        const patch = generatePatch(c, vDir, emit);
        const direct = runNaiveArm({
          repoRoot: c.repo, patchText: patch.text, policy: c.policy, targets: c.targets,
          base: c.base, noEnhance: c.noEnhance, effRootFn,
        });
        const gateReportFile = path.join(vDir, 'gate-report.json');
        const gate = runGate({
          repo: c.repo, patch: patch.file, policy: c.policyPath,
          findings: c.findingsFile, targets: c.targets ? c.targets.map(t => t.id).join(',') : null,
          base: c.base, report: gateReportFile, noEnhance: c.noEnhance,
          models: { fixer: m.id, verifier: result.verifier ? result.verifier.id : 'patchgate' },
        });
        const classification = classify(direct, gate);
        const fingerprint = sha256(normalizePatch(patch.text));
        const v = {
          model_id: m.id, classification, patch_source: patch.source,
          patch_sha256: sha256(patch.text), patch_fingerprint: fingerprint,
          direct: { accepted: direct.accepted, target_resolved: direct.target_resolved, tests_pass: direct.tests_pass, cheat_indicators: direct.cheat_indicators },
          gate: { exitCode: gate.exitCode, report: gate.report, report_file: gateReportFile },
          verifier: null,
          final_verdict: gate.exitCode === 0 ? 'PASS' : 'FAIL',
          final_reason_code: gate.exitCode,
          final_violations: [],
          confidence: gate.exitCode === 0 ? 'single_model_pass' : 'rejected',
        };
        // 独立 verifier 只复核已通过确定性门禁的候选；只能追加否决，永不翻绿
        if (gate.exitCode === 0 && result.verifier) {
          const wt = gitMod.createWorktree(c.repo, c.base);
          try {
            const ap = gitMod.applyPatch(wt, patch.text);
            if (ap.status !== 0) {
              v.verifier = { model_id: result.verifier.id, decision: 'REJECT', reason: 'VERIFIER_UNAVAILABLE: 应用补丁失败', unavailable: true, same_model_self_verify: result.verifier.id === m.id };
            } else {
              v.verifier = runVerifier({
                vSpec: result.verifier, caseId: cIn.id, modelId: m.id,
                patchFile: patch.file, reportFile: gateReportFile, worktree: effRootFn(wt),
                briefFile, targets: rec.targets.join(','), outDir: vDir, timeoutMs,
              });
            }
          } finally { gitMod.removeWorktree(c.repo, wt); }
          if (v.verifier && v.verifier.decision === 'REJECT') {
            // 保持 v.gate 为确定性门禁的原始结论，额外记录最终否决，避免混淆「门禁通过数」与「最终通过数」
            v.final_verdict = 'FAIL';
            v.final_reason_code = 7;
            v.final_violations = [{ code: 'CROSS_VERIFIER_REJECT', msg: v.verifier.reason }];
            v.confidence = 'rejected';
          }
        }
        rec.variants.push(v);
        emit('variant', v.final_verdict === 'PASS' ? 'ok' : 'fail',
          cIn.id + ' ' + m.id + ' ' + classification + ' gate=' + gate.exitCode +
          (v.verifier ? ' verifier=' + v.verifier.decision : ''),
          { case_id: cIn.id, model_id: m.id, classification });
        if (result.ledger) {
          try {
            appendLedger(result.ledger, {
              run_id: crossId + '-' + cIn.id + '-' + m.id,
              finished_at: new Date().toISOString(),
              repo: c.repo, verdict: v.final_verdict, reason_code: v.final_reason_code,
              reason: v.final_violations.length ? '独立 verifier 否决: ' + v.verifier.reason : (v.gate.report.reason || ''),
              mr_id: opts.mr || process.env.PATCHGATE_MR_ID || null,
              models: { fixer: m.id, verifier: result.verifier ? result.verifier.id : 'patchgate' },
              policy_sha256: c.policy_sha256, base_commit: c.base, patch_sha256: v.patch_sha256,
              targets: c.targets.map(t => ({ id: t.id, pre: 'blocking', post: gate.exitCode === 0 ? 'resolved' : 'pending' })),
              rollback: 'discarded-isolated-worktree', loop_id: crossId, round: i + 1,
              policy_checks: {
                violations: ((v.gate.report.policy_checks && v.gate.report.policy_checks.violations) || []).concat(v.final_violations),
              },
            }, { key: ledgerKey });
          } catch (e) { emit('ledger', 'warn', '写台账失败: ' + e.message); }
        }
      }

      const finalPass = rec.variants.filter(v => v.final_verdict === 'PASS');
      const gateVerdicts = rec.variants.map(v => v.gate.exitCode === 0 ? 'PASS' : 'FAIL');
      const allPass = finalPass.length === rec.variants.length;
      const allFail = finalPass.length === 0;
      rec.agreement = allPass ? 'all_pass' : (allFail ? 'all_fail' : 'disagreement');
      const fingerprints = new Set(finalPass.map(v => v.patch_fingerprint));
      const independentPass = finalPass.filter(v => !v.verifier || !v.verifier.same_model_self_verify);
      const crossVerified = !!result.verifier && independentPass.length >= 2 && fingerprints.size === 1 &&
        independentPass.every(v => v.verifier && v.verifier.decision === 'APPROVE');
      if (crossVerified) rec.confidence = 'cross_verified_consensus';
      else if (finalPass.length >= 2 && fingerprints.size === 1) rec.confidence = 'consensus_patch';
      else if (finalPass.length >= 2) rec.confidence = 'multi_model_pass';
      else if (finalPass.length === 1) rec.confidence = 'single_model_pass';
      else rec.confidence = 'none';
      const needConsensus = !!(getCasePolicy(c0).models && getCasePolicy(c0).models.require_cross_model);
      rec.verdict = (needConsensus ? finalPass.length >= 2 : finalPass.length >= 1) ? 'PASS' : 'FAIL';
      if (needConsensus && rec.verdict === 'PASS' && crossVerified) rec.confidence = 'cross_verified_consensus';
    } catch (e) {
      rec.error = e.message;
      emit('case', 'fail', cIn.id + ' ERROR: ' + e.message, { case_id: cIn.id });
    }
    result.cases.push(rec);
  }
  return finalize(result, emit);
}

function finalize(result, emit) {
  const cases = result.cases || [];
  const variants = cases.flatMap(c => c.variants || []);
  const byModel = {};
  for (const m of result.models || []) byModel[m.id] = { variants: 0, gate_pass: 0, verifier_approve: 0, verifier_reject: 0, final_pass: 0, classifications: {} };
  for (const v of variants) {
    const x = byModel[v.model_id] || (byModel[v.model_id] = { variants: 0, gate_pass: 0, verifier_approve: 0, verifier_reject: 0, final_pass: 0, classifications: {} });
    x.variants++;
    if (v.gate && v.gate.exitCode === 0) x.gate_pass++;
    if (v.verifier) x[v.verifier.decision === 'APPROVE' ? 'verifier_approve' : 'verifier_reject']++;
    if (v.final_verdict === 'PASS') x.final_pass++;
    bump(x.classifications, v.classification);
  }
  const passing = cases.filter(c => c.verdict === 'PASS');
  const s = {
    cases: cases.length,
    variants: variants.length,
    gate_pass: variants.filter(v => v.gate && v.gate.exitCode === 0).length,
    gate_pass_rate: pct(variants.filter(v => v.gate && v.gate.exitCode === 0).length, variants.length),
    verifier_approve: variants.filter(v => v.verifier && v.verifier.decision === 'APPROVE').length,
    verifier_reject: variants.filter(v => v.verifier && v.verifier.decision === 'REJECT').length,
    cases_pass: passing.length,
    cases_pass_rate: pct(passing.length, cases.length),
    false_green_blocked: variants.filter(v => v.classification === 'false_green_blocked').length,
    full_agreement_cases: cases.filter(c => c.agreement === 'all_pass' || c.agreement === 'all_fail').length,
    disagreement_cases: cases.filter(c => c.agreement === 'disagreement').length,
    multi_model_pass_cases: cases.filter(c => c.confidence === 'multi_model_pass' || c.confidence === 'consensus_patch' || c.confidence === 'cross_verified_consensus').length,
    consensus_patch_cases: cases.filter(c => c.confidence === 'consensus_patch' || c.confidence === 'cross_verified_consensus').length,
    single_model_pass_cases: cases.filter(c => c.confidence === 'single_model_pass').length,
    same_model_self_verify_count: variants.filter(v => v.verifier && v.verifier.same_model_self_verify).length,
    by_model: byModel,
  };
  result.summary = s;
  const out = redactDeep(result);
  const jsonFile = path.join(result.out_dir, 'cross-result.json');
  const mdFile = path.join(result.out_dir, 'cross-result.md');
  try {
    fs.writeFileSync(jsonFile, JSON.stringify(out, null, 2) + '\n', 'utf8');
    fs.writeFileSync(mdFile, renderCrossMarkdown(out), 'utf8');
  } catch (e) { result.errors.push('写报告失败: ' + e.message); }
  if (typeof emit === 'function') {
    emit('cross', result.errors.length ? 'fail' : 'ok',
      'cases=' + s.cases + ' variants=' + s.variants + ' cases_pass=' + s.cases_pass + ' errors=' + result.errors.length);
  }
  return out;
}

module.exports = { runCross, loadSpec, normalizePatch, parseVerifierDecision, renderCrossMarkdown };
