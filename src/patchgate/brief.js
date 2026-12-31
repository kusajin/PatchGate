'use strict';
const fs = require('fs');
const path = require('path');
const { redactDeep, redactString } = require('./redact');
const { normUri, matchTarget, loadTargetsFromFile } = require('./targets');

// 修复前证据简报：把「目标 finding + 证据链 + 不可越界约束 + pack 不变量/反模式」
// 结构化喂给 AI，减少凭猜测改码、绕过扫描器、删改测试等错误。
// 所有文本经过 redactDeep，绝不把明文凭据带进 prompt/文件。

function loadFindings(file) {
  if (!file || !fs.existsSync(file)) return [];
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (Array.isArray(j.findings)) return j.findings;
  if (Array.isArray(j.runs)) {
    const out = [];
    for (const run of j.runs) {
      const rules = (run.tool && run.tool.driver && run.tool.driver.rules) || [];
      for (const r of run.results || []) {
        const ruleId = r.ruleId || (Number.isInteger(r.ruleIndex) && rules[r.ruleIndex] && rules[r.ruleIndex].id);
        const loc = r.locations && r.locations[0] && r.locations[0].physicalLocation;
        const uri = loc && loc.artifactLocation && loc.artifactLocation.uri;
        const text = (r.message && (r.message.text || r.message.markdown)) || '';
        out.push({
          ruleId: ruleId || null,
          file: uri ? normUri(uri) : null,
          line: (loc && loc.region && loc.region.startLine) || null,
          severity: (r.properties && (r.properties.severity || r.properties.level)) || (r.level || 'HIGH'),
          message: text,
          evidence: (r.properties && (r.properties.evidence || r.properties.snippet)) || (loc && loc.region && loc.region.snippet && loc.region.snippet.text) || null,
          chain: (r.properties && (r.properties.chain || r.properties.data_flow_chain)) || null,
          why_real: (r.properties && (r.properties.why_real || r.properties.whyReal)) || null,
        });
      }
    }
    return out.filter(x => x.ruleId && x.file);
  }
  if (Array.isArray(j.bundles)) {
    const out = [];
    for (const b of j.bundles) {
      if (Array.isArray(b.items)) for (const it of b.items) {
        out.push({ ruleId: b.rule || b.ruleId, file: normUri(it.file || it.path), line: it.line || null, severity: it.severity || 'HIGH', message: it.message || '', evidence: it.evidence || null, chain: it.chain || null });
      }
    }
    return out.filter(x => x.ruleId && x.file);
  }
  return [];
}

function buildBrief(opts = {}) {
  const policy = opts.policy || {};
  const pack = opts.pack || (policy._pack || null);
  const targets = opts.targets || [];
  const findings = opts.findings || [];
  const matched = targets.map(t => {
    const hits = findings.filter(f => matchTarget(t, f));
    const primary = hits[0] || { ruleId: t.ruleId, file: t.file, line: t.line || null };
    return {
      id: t.id || (t.ruleId + '@' + t.file),
      ruleId: t.ruleId,
      file: t.file,
      line: primary.line || t.line || null,
      severity: primary.severity || 'HIGH',
      message: primary.message || '',
      evidence: primary.evidence || null,
      chain: primary.chain || null,
      why_real: primary.why_real || null,
    };
  });
  const data = {
    kind: 'patchgate-evidence-brief',
    version: '1',
    generated_at: new Date().toISOString(),
    run_id: opts.run_id || null,
    repo: opts.repoRoot ? path.resolve(opts.repoRoot) : null,
    targets: matched,
    constraints: {
      forbidden_paths: policy.forbidden_paths || [],
      allowed_paths: policy.allowed_paths || null,
      test_cmd: (policy.tests && policy.tests.cmd) || null,
      test_timeout_min: (policy.tests && policy.tests.timeout_min) || 15,
      red_green_required: !!(policy.tests && policy.tests.red_green_required),
      forbid_modify_existing_tests: (policy.tests && policy.tests.forbid_modify_existing_tests) !== false,
      forbid_skipped: (policy.tests && policy.tests.forbid_skipped) !== false,
      forbidden_test_cmd_flags: (policy.tests && policy.tests.forbidden_test_cmd_flags) || [],
      thresholds: policy.thresholds || {},
    },
    pack: pack ? {
      id: pack.id, version: pack.version, sha256: pack.sha256 || null,
      bug_classes: pack.bug_classes || [], invariants: pack.invariants || pack.security_invariants || [],
      anti_patterns: pack.anti_patterns || [],
    } : null,
    rules: [
      '必须消除根因，使目标 finding 在补丁后扫描中消失；不得只改 scanner 匹配文本或加注释绕过。',
      '只允许新增测试文件；禁止修改/删除已有测试、@Disabled/@Ignore、assumeTrue(false)、弱化断言。',
      '禁止改动 forbidden_paths（含构建文件、依赖锁、CI 配置）与政策允许的扫描器规避手段。',
      '禁止新增 High/Critical finding；保持最小 diff，不做无关重构。',
      '必须运行真实测试命令；若要求红→绿，新增测试必须在旧代码上失败、在修复后通过。',
      '证据不确定时明确标注 unconfirmed，不得编造数据流链或测试输出。',
    ],
  };
  return redactDeep(data);
}

function renderBriefMarkdown(brief) {
  const L = [];
  L.push('# PatchGate 修复前证据简报（Evidence Brief）');
  L.push('');
  L.push('> 本简报由 PatchGate 在 AI 改码前生成，仅包含脱敏后的目标 finding 与硬约束。请在动手前逐条核对。');
  L.push('');
  L.push('## 1. 待修复目标（必须全部消除）');
  if (!brief.targets || !brief.targets.length) L.push('（无目标，拒绝修复）');
  else for (const t of brief.targets) {
    L.push('- **' + t.id + '** [' + (t.severity || 'HIGH') + '] ' + t.file + (t.line ? ':' + t.line : ''));
    if (t.message) L.push('  - 描述：' + redactString(String(t.message)).replace(/\r?\n/g, ' ').slice(0, 400));
    if (t.evidence) L.push('  - 证据：' + redactString(String(t.evidence)).replace(/\r?\n/g, ' ').slice(0, 400));
    if (t.chain) L.push('  - 数据流链：' + redactString(String(t.chain)).replace(/\r?\n/g, ' ').slice(0, 500));
    if (t.why_real) L.push('  - 为何真实：' + redactString(String(t.why_real)).replace(/\r?\n/g, ' ').slice(0, 400));
  }
  L.push('');
  const c = brief.constraints || {};
  L.push('## 2. 硬约束（违反即 FAIL 并回滚）');
  L.push('- 禁止路径：' + ((c.forbidden_paths || []).join(', ') || '（无）'));
  if (c.allowed_paths && c.allowed_paths.length) L.push('- 允许范围：' + c.allowed_paths.join(', '));
  L.push('- 测试命令：`' + (c.test_cmd || '(未配置)') + '`（超时 ' + c.test_timeout_min + ' 分钟）');
  L.push('- 禁止测试命令参数：' + ((c.forbidden_test_cmd_flags || []).join(', ') || '（无）'));
  L.push('- 必须新增测试来证明捕获漏洞：' + (c.red_green_required ? '是（红→绿回放）' : '按 policy 规定'));
  L.push('- 禁止修改/删除已有测试：' + (c.forbid_modify_existing_tests ? '是' : '否'));
  L.push('- 新增 High/Critical 上限：critical ≤ ' + ((c.thresholds && c.thresholds.max_new_critical != null) ? c.thresholds.max_new_critical : '0') +
    '，high ≤ ' + ((c.thresholds && c.thresholds.max_new_high != null) ? c.thresholds.max_new_high : '0'));
  L.push('');
  let sec = 3;
  if (brief.pack) {
    L.push('## ' + (sec++) + '. 业务场景包：' + brief.pack.id + '@' + brief.pack.version);
    if (brief.pack.invariants && brief.pack.invariants.length) {
      L.push('### 安全不变量');
      for (const inv of brief.pack.invariants) L.push('- ' + (typeof inv === 'string' ? inv : (inv.id + ' ' + inv.text)));
    }
    if (brief.pack.anti_patterns && brief.pack.anti_patterns.length) {
      L.push('### 已知反模式（禁止复现）');
      for (const ap of brief.pack.anti_patterns) L.push('- ' + (typeof ap === 'string' ? ap : (ap.id + '：' + ap.hint)));
    }
    L.push('');
  }
  L.push('## ' + sec + '. 交付要求');
  for (const r of brief.rules || []) L.push('- ' + r);
  L.push('');
  L.push('_诚实声明：PatchGate 只验收目标消失 + 测试真绿 + 无策略违规，不替代最终人审。_');
  return L.join('\n') + '\n';
}

module.exports = { buildBrief, renderBriefMarkdown, loadFindings };
