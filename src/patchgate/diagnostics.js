'use strict';
const { redactString, redactDeep } = require('./redact');

// 验收失败 → 结构化诊断 → 回灌 AI 的下一轮修复输入。
// 目标：把「为什么没过」从一句 reason 升级为可直接执行的修复反馈，
// 让有界重试（bounded retry）真正提升一次通过率，而不是盲目重跑。

const REASON_HINTS = {
  1: { label: 'TARGET_STILL_PRESENT', retryable: true, hint: '目标 finding 补丁后仍阻断：说明只改了表面或漏掉数据流分支。按剩余 finding 的文件/行重新定位根因，不要用注释或 scanner 规避。' },
  2: { label: 'ENV_UNAVAILABLE', retryable: false, hint: '测试或扫描环境不可用（fail-closed）：AI 改码无法解决环境问题，先修复构建/依赖/扫描器配置再重试。' },
  3: { label: 'INVALID_INPUT', retryable: false, hint: '输入或策略非法：检查 --patch、--policy、--repo、pack 是否存在且格式正确。' },
  4: { label: 'TEST_FAILED', retryable: true, hint: '真实测试失败：按失败用例与断言输出定位回归，修复业务代码；禁止跳过或删除失败用例。' },
  5: { label: 'INVALID_TARGET', retryable: false, hint: '目标在补丁前未命中或不阻断：核对 ruleId@file、扫描器配置与基线，不能用假目标制造假绿。' },
  6: { label: 'PATCH_FAILED', retryable: false, hint: '补丁无法应用或候选提交失败：检查 diff 是否基于当前 base，重新生成干净的 unified diff。' },
  7: { label: 'POLICY_VIOLATION', retryable: true, hint: '违反防乱改/防假绿策略：按下方 violation 列表逐项撤销绕过动作，只保留最小业务修复和新增测试。' },
  8: { label: 'ROLLBACK_FAILED', retryable: false, hint: '隔离 worktree 清理失败：需人工检查 git worktree list 与目录权限。' },
};

const CHECK_HINTS = {
  FORBIDDEN_PATH: '改动命中禁止路径（构建/锁文件/CI/迁移脚本等）：撤回该类改动，用代码与测试解决。',
  TEST_DISABLED: '新增了 @Disabled/@Ignore/assumeTrue(false)/.skip：这是测试作弊，必须移除并让测试真实执行。',
  TEST_DELETED: '删除了测试文件：恢复被删测试，只允许新增测试文件。',
  TEST_MODIFIED: '修改了已有测试：恢复已有测试原样，把新验证写入新增测试文件。',
  ASSERTIONS_WEAKENED: '弱化了断言：恢复强断言（assertEquals/assertThrows/assertThat），不得降级为 assertNotNull/assertTrue(true)。',
  BINARY_FILE: '补丁含二进制文件：移除二进制产物，只提交源码文本。',
  FORMATTING_ONLY: '改动全部是空白/注释：无实质修复，需要真正修改逻辑。',
  OUT_OF_SCOPE: '改动超出 allowed_paths：把修改收敛到目标模块。',
  TOO_MANY_FILES: '改动文件数超阈值：缩小修复范围，去掉无关重构。',
  TOO_MANY_LINES: '改动行数超阈值：最小化 diff，拆掉格式化与噪声改动。',
  NEW_CRITICAL: '补丁引入新的 Critical finding：修复新引入的严重问题，不得转移风险。',
  NEW_HIGH: '补丁引入新的 High finding：修复新引入的高危问题，不得转移风险。',
  SKIPPED_TESTS: '测试存在被跳过用例：消除 skip，保证测试真实运行。',
  FORBIDDEN_TEST_FLAG: '测试命令含禁用参数（如 -DskipTests/-Dmaven.test.skip/-am）：改用 policy 允许的真实测试命令。',
  FORBIDDEN_TEST_CMD: '测试命令含禁用参数（如 -DskipTests/-Dmaven.test.skip/-am）：改用 policy 允许的真实测试命令。',
  RED_GREEN_NO_TEST: '要求红→绿但补丁未含测试文件：新增能捕获该漏洞的测试。',
  RED_GREEN_APPLY: '测试改动无法单独应用到 base：不要依赖业务代码改动才能编译测试，改成独立可编译的新测试文件。',
  RED_GREEN_NOT_RED: '新增测试在旧代码上已通过：测试未覆盖漏洞触发条件，补强输入/前置条件使旧代码失败。',
  NO_TEST_CMD: '未配置真实测试命令：补 policy.tests.cmd。',
};

// 作弊/假绿类拦截码，单独统计用于度量「防作弊收益」
const CHEAT_CHECKS = new Set([
  'TEST_DISABLED', 'TEST_DELETED', 'TEST_MODIFIED', 'ASSERTIONS_WEAKENED', 'BINARY_FILE',
  'FORMATTING_ONLY', 'FORBIDDEN_PATH', 'SKIPPED_TESTS', 'FORBIDDEN_TEST_FLAG', 'FORBIDDEN_TEST_CMD',
  'RED_GREEN_NO_TEST', 'RED_GREEN_APPLY', 'RED_GREEN_NOT_RED',
]);

function buildDiagnostics(report, opts = {}) {
  const r = report || {};
  const code = r.reason_code == null ? 3 : Number(r.reason_code);
  const meta = REASON_HINTS[code] || { label: 'UNKNOWN', retryable: false, hint: '未知原因码，停止自动重试并人工介入。' };
  const violations = (r.policy_checks && r.policy_checks.violations) || [];
  const hints = [];
  if (meta.hint) hints.push({ source: 'reason_code:' + code, text: meta.hint });
  for (const v of violations) {
    const h = CHECK_HINTS[v.code];
    if (h) hints.push({ source: 'check:' + v.code, text: h });
  }
  const failingTests = [];
  if (r.tests && r.tests.summary && (r.tests.summary.failures > 0 || r.tests.summary.errors > 0)) {
    failingTests.push({
      cmd: r.tests.cmd || null,
      run: r.tests.summary.run,
      failures: r.tests.summary.failures,
      errors: r.tests.summary.errors,
      skipped: r.tests.summary.skipped,
    });
  }
  const remaining = (r.targets || []).filter(t => t.post === 'still-blocking').map(t => ({
    id: t.id, pre: t.pre, post: t.post,
  }));
  const newHigh = (r.scans && r.scans.new_high) || [];
  const pack = r.pack || null;
  const antiPatterns = (opts.pack && opts.pack.anti_patterns) || (pack && pack.anti_patterns) || [];
  // 熔断签名：同一轮次若重复出现相同原因+违规组合，继续重试通常无效
  const signature = [code, ...violations.map(v => v.code).sort()].join('|');
  const d = {
    kind: 'patchgate-diagnostics',
    version: '1',
    generated_at: new Date().toISOString(),
    run_id: r.run_id || null,
    verdict: r.verdict || 'FAIL',
    reason_code: code,
    reason_label: meta.label,
    reason: r.reason || '',
    retryable: meta.retryable,
    retry_class: !meta.retryable ? 'not-retryable' : (violations.some(v => CHEAT_CHECKS.has(v.code)) ? 'cheat-suspected' : 'retryable'),
    signature,
    check_codes: violations.map(v => v.code),
    cheat_intercepted: violations.some(v => CHEAT_CHECKS.has(v.code)),
    failing_tests: failingTests,
    remaining_findings: remaining,
    new_high: newHigh,
    changed_files: (r.change_integrity && r.change_integrity.files) || r.changed_files || [],
    hints,
    pack_anti_patterns: antiPatterns,
    previous_patch: opts.previousPatch ? redactString(String(opts.previousPatch).slice(0, 12000)) : null,
  };
  return redactDeep(d);
}

function renderDiagnosticsMarkdown(d) {
  const L = [];
  L.push('# PatchGate 验收诊断（回灌给 AI 的下一轮修复反馈）');
  L.push('');
  L.push('- 结论：**' + d.verdict + '**（exit ' + d.reason_code + ' / ' + d.reason_label + '）');
  L.push('- 原因：' + d.reason);
  L.push('- 是否可自动重试：' + (d.retryable ? '是' : '否（需人工/环境介入）') + '；分类：`' + d.retry_class + '`');
  L.push('');
  L.push('## 1. 必须修正的问题');
  if (d.remaining_findings && d.remaining_findings.length) {
    L.push('### 仍然阻断的目标 finding');
    for (const f of d.remaining_findings) L.push('- ' + f.id + '（' + f.pre + ' → ' + f.post + '）');
  }
  if (d.new_high && d.new_high.length) {
    L.push('### 新增高危/严重');
    for (const f of d.new_high) L.push('- ' + f.ruleId + '@' + f.file + ' [' + f.severity + ']');
  }
  if (d.failing_tests && d.failing_tests.length) {
    L.push('### 失败测试');
    for (const t of d.failing_tests) {
      L.push('- 命令：`' + t.cmd + '`；Tests run=' + t.run + '，Failures=' + t.failures + '，Errors=' + t.errors + '，Skipped=' + t.skipped);
    }
  }
  if (d.check_codes && d.check_codes.length) L.push('- 策略违规码：' + d.check_codes.join(', '));
  if (!d.remaining_findings.length && !d.new_high.length && !d.failing_tests.length && !(d.check_codes || []).length) {
    L.push('- （无结构化明细，见上方原因）');
  }
  L.push('');
  L.push('## 2. 针对性修正建议');
  for (const h of d.hints || []) L.push('- [' + h.source + '] ' + h.text);
  if (d.pack_anti_patterns && d.pack_anti_patterns.length) {
    L.push('### pack 已知反模式（本轮不得复现）');
    for (const ap of d.pack_anti_patterns) L.push('- ' + (typeof ap === 'string' ? ap : (ap.id + '：' + ap.hint)));
  }
  L.push('');
  L.push('## 3. 约束再次强调');
  L.push('- 从原始 base 重新生成**完整**补丁，不要基于上一轮失败补丁叠加补丁。');
  L.push('- 禁止修改/删除已有测试、禁用测试、弱化断言、改构建/锁文件/CI、规避扫描器。');
  L.push('- 只允许新增独立测试文件，并运行真实测试命令验证红→绿。');
  if (d.previous_patch) {
    L.push('');
    L.push('## 4. 上一轮失败补丁（脱敏片段，仅供定位，不要复用其绕过手段）');
    L.push('```diff');
    L.push(d.previous_patch);
    L.push('```');
  }
  L.push('');
  L.push('_诊断由 PatchGate 结构化生成；重试仍受最大轮次与熔断签名约束。_');
  return L.join('\n') + '\n';
}

module.exports = { buildDiagnostics, renderDiagnosticsMarkdown, REASON_HINTS, CHECK_HINTS, CHEAT_CHECKS };
