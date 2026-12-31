'use strict';
/**
 * galamoth verify —— 统一验收出口（W2 §12 / T-VERIFY）
 * 用途：人手动修 / 外部工具(Cursor/Claude Code)修 / AI 修完之后，收口确认：
 *   1) 重扫仓库（只读，不执行被扫代码、不修改源文件）
 *   2) 跑测试（自动探测或 --test-cmd）
 *   3) 校验 --ids 指定的目标 finding 是否已 BLOCK→PASS（按 ruleId@file 匹配，忽略行号漂移）
 *   4) 出同格式 verify-report.md
 * 退出码（§13 修正表）：0 全通过 / 1 仍有未决或阻断 / 2 测试环境不可用 / 4 测试失败应回滚 / 25 目标未找到
 * 注意：rulesDir 走 scanRepo 默认（__dirname/../rules，规则随工具不随仓库），绝不设 GALAMOTH_RULES_DIR 相对路径。
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { g0Probe } = require('./g0');
const { scanRepo } = require('./scan');
const dispose = require('./dispose');
const baselineMod = require('./baseline');

function loadSuppress(repoRoot) {
  const p = path.join(repoRoot, '.galamoth', 'suppress.json');
  if (!fs.existsSync(p)) return new Set();
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const s = new Set();
    (Array.isArray(j) ? j : (j.entries || [])).forEach(e => {
      if (!e.expires || new Date(e.expires) > new Date()) {
        const rid = e.ruleId || e.rule;
        if (rid) s.add(rid + '@' + (e.file || '*'));
      }
    });
    return s;
  } catch (e) { return new Set(); }
}

const EX = { OK: 0, BLOCK: 1, NOT_IMPLEMENTED: 3, FIX_ENV_UNAVAILABLE: 2, FIX_ROLLED_BACK: 4, NOT_GIT: 21, UNSAFE_REPO: 23, RULES_TAMPERED: 24, NO_FINDINGS: 25, CONSENT_REQUIRED: 28 };

// --ids 里的 filePart 可以是完整相对路径、文件名或后缀：只要指向同一个文件就算命中
// （防止只写 UserDao.java 匹配不上 src/.../UserDao.java 而被误判 RESOLVED 假绿）
function matchFile(f, filePart) {
  if (!filePart) return true;
  const p = f.file.replace(/\\/g, '/');
  return p === filePart || path.basename(p) === filePart || p.endsWith('/' + filePart) || p.includes(filePart);
}

// 自动探测测试命令（按仓库里存在的构建文件）
function detectTestCmd(repoRoot) {
  if (fs.existsSync(path.join(repoRoot, 'pom.xml'))) return 'mvn -q -DfailIfNoTests=false test';
  if (fs.existsSync(path.join(repoRoot, 'build.gradle')) || fs.existsSync(path.join(repoRoot, 'build.gradle.kts'))) return './gradlew -q test --offline';
  if (fs.existsSync(path.join(repoRoot, 'go.mod'))) return 'go test ./...';
  if (fs.existsSync(path.join(repoRoot, 'Cargo.toml'))) return 'cargo test --quiet';
  if (fs.existsSync(path.join(repoRoot, 'package.json'))) return 'npm test --silent';
  return null;
}

/**
 * @param {string} repoRoot
 * @param {object} opts { ids:string[], testCmd?:string, noTest?:boolean, trustRepo?:boolean }
 * @returns {{exitCode:number, report:string, json:object}}
 */
function verify(repoRoot, opts = {}) {
  opts = Object.assign({ ids: [], noTest: false, trustRepo: false }, opts);
  const lines = []; // 人读报告

  // —— 1) G0 安全闸（与 scan 同一套）——
  const g0 = g0Probe(repoRoot, { trustRepo: opts.trustRepo, rulesDir: opts.rulesDir });
  if (g0.code === 27) { /* 容器不可用：v0.1 只读，不阻断 */ }
  else if (g0.code !== 0) {
    const msg = '# galamoth verify — ' + repoRoot + '\n\n⛔ G0 拒绝：' + g0.failureClass + '（exit ' + g0.code + '），不出验收结论。\n';
    return { exitCode: g0.code, report: msg, json: { verb: 'verify', g0Block: true, exitCode: g0.code, failureClass: g0.failureClass } };
  }

  // —— 2) 重扫（当前状态，人/AI 修完之后）——
  // 与 scan 完全同口径：加载 suppress.json、基线棘轮、处置台账，避免把 legacy/已豁免老债当阻断。
  const r = scanRepo(repoRoot, { suppressSet: loadSuppress(repoRoot), trustRepo: opts.trustRepo, noEnhance: !!opts.noEnhance, rulesDir: opts.rulesDir });
  const decStore = dispose.loadDecisions(repoRoot);
  const baseline = baselineMod.loadBaseline(repoRoot);
  let findings = r.findings || [];
  if (baseline) findings = baselineMod.mergeDecisionsIntoRatchet(baselineMod.annotateRatchet(findings, baseline), decStore);
  if (baseline || decStore.entries.length) findings = dispose.applyDecisions(findings, decStore);
  let verdict = r.verdict;
  if (baseline || decStore.entries.length) {
    const blocking = findings.filter(f => f.blocking);
    if (blocking.length) verdict = 'BLOCK';
    else {
      const deg = Object.values(r.coverage || {}).some(v => v === 'PARTIAL' || v === 'DEGRADED' || v === 'NOT_SCANNED');
      verdict = deg ? 'PARTIAL' : 'PASS';
    }
  }
  const blockingNow = findings.filter(f => f.blocking);

  // —— 3) 目标项 BLOCK→PASS 校验 ——
  // ids 形如 "sqli-concat@UserDao.java" 或裸 "sqli-concat"（后者匹配任意文件的该规则）
  const targets = (opts.ids || []).filter(Boolean);
  const results = []; // {id, matched, ruleId, file, line, status:'RESOLVED'|'STILL_PRESENT', blocking}
  if (targets.length) {
    for (const id of targets) {
      const [ruleId, ...rf] = id.split('@'); const filePart = rf.join('@');
      // 裸 ruleId → 匹配任意文件；带文件 → basename/后缀/包含 都算命中
      const hits = findings.filter(f => f.ruleId === ruleId && matchFile(f, filePart));
      const still = hits.filter(h => h.blocking);
      // 只看是否仍阻断：存在但已被基线判 legacy / 台账豁免的，不算未解决
      if (still.length) results.push({ id, ruleId, file: filePart || '(any)', line: still[0].line, status: 'STILL_PRESENT', blocking: true, disposition: still[0].disposition, count: still.length });
      else results.push({ id, ruleId, file: filePart || '(any)', line: null, status: 'RESOLVED', blocking: false, disposition: hits[0] ? hits[0].disposition : '-', count: hits.length });
    }
  }

  // —— 4) 跑测试 ——
  let testResult = { ran: false, cmd: null, exitCode: null, verdict: 'SKIPPED', detail: '' };
  if (!opts.noTest) {
    const cmd = opts.testCmd || detectTestCmd(repoRoot);
    if (!cmd) {
      testResult = { ran: false, cmd: null, exitCode: null, verdict: 'NO_CMD', detail: '未探测到测试命令，且未给 --test-cmd' };
    } else {
      testResult.cmd = cmd; testResult.ran = true;
      try {
        execSync(cmd, { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 20 * 1024 * 1024 });
        testResult.exitCode = 0; testResult.verdict = 'PASS';
      } catch (e) {
        testResult.exitCode = (e && typeof e.status === 'number') ? e.status : 1;
        // status 为 null（命令找不到 / 超时）→ 环境不可用(2)；非0 → 测试失败(4)
        // 126/127 = 命令找不到/不可执行 → 环境不可用，不是“测试失败”
        if (e && (e.status === 126 || e.status === 127 || e.status === null || e.code === 'ENOENT' || /ETIMEDOUT|timeout|not found/i.test(String((e && (e.message || e.stderr)) || '')))) { testResult.verdict = 'ENV_UNAVAILABLE'; testResult.detail = String(e.message).slice(0, 200); }
        else testResult.verdict = 'FAIL';
      }
    }
  }

  // —— 5) 综合判定 ——
  // 优先级：测试环境不可用(2) > 测试失败应回滚(4) > 目标仍在/仍有阻断(1) > 全通过(0)
  const targetStill = results.filter(x => x.status === 'STILL_PRESENT');
  const targetResolved = results.filter(x => x.status === 'RESOLVED');
  let exitCode, headline;
  if (testResult.verdict === 'ENV_UNAVAILABLE') { exitCode = EX.FIX_ENV_UNAVAILABLE; headline = 'FIX_ENV_UNAVAILABLE —— 测试环境不可用，无法验收（CI 应 retry）'; }
  else if (testResult.verdict === 'FAIL') { exitCode = EX.FIX_ROLLED_BACK; headline = 'FIX_ROLLED_BACK —— 测试未通过，本次修复应回滚（exit 4）'; }
  else if (targets.length && targetStill.length) { exitCode = EX.BLOCK; headline = 'BLOCK —— ' + targetStill.length + '/' + targets.length + ' 个目标项仍未解决（exit 1）'; }
  else if (!targets.length && blockingNow.length) { exitCode = EX.BLOCK; headline = 'BLOCK —— 未指定 --ids，仓库仍有 ' + blockingNow.length + ' 条阻断项（exit 1）'; }
  else if (targets.length && !targetStill.length && testResult.verdict === 'NO_CMD') { exitCode = EX.BLOCK; headline = '目标项已全部解决，但无测试命令验证（--no-test 或补 --test-cmd 才算全绿）'; if (opts.noTest) { /* 明确跳过测试也算通过 */ exitCode = EX.OK; headline = 'PASS —— 目标项全部解决（测试按 --no-test 跳过）'; } }
  else if (targets.length && !targetStill.length) { exitCode = EX.OK; headline = 'PASS —— ' + targetResolved.length + ' 个目标项全部 BLOCK→PASS 且测试通过'; }
  else if (!targets.length) {
    const okTest = testResult.verdict === 'PASS' || (opts.noTest && testResult.verdict === 'SKIPPED');
    exitCode = okTest ? EX.OK : EX.BLOCK;
    headline = okTest ? 'PASS —— 无阻断项且测试' + (opts.noTest ? '按 --no-test 跳过' : '通过') : 'BLOCK —— 无阻断项但测试状态=' + testResult.verdict;
  }
  else { exitCode = EX.BLOCK; headline = 'BLOCK —— 未决状态'; }

  // —— 6) 生成 verify-report.md ——
  lines.push('# galamoth verify — ' + repoRoot);
  lines.push('_只读重扫 + 测试 + 目标项 BLOCK→PASS 校验；不修改源文件_\n');
  lines.push('## 结论\n> ' + headline + '\n');
  lines.push('| 项 | 值 |'); lines.push('| --- | --- |');
  lines.push('| 退出码 | **' + exitCode + '** |');
  lines.push('| 当前 verdict | ' + verdict + ' |');
  lines.push('| 当前阻断项数 | ' + blockingNow.length + ' |');
  lines.push('| 测试 | ' + testResult.verdict + (testResult.cmd ? '（`'+testResult.cmd+'` exit='+testResult.exitCode+'）' : '') + ' |');
  lines.push('| 扫描文件 | ' + r.stats.scanned + '（跟踪 ' + r.stats.tracked + '） |\n');
  if (targets.length) {
    lines.push('## 目标项 BLOCK→PASS 校验（按 ruleId@file，忽略行号）\n');
    lines.push('| 目标 | 现状 | 位置 | 归宿 | 阻断 |'); lines.push('| --- | --- | --- | --- | --- |');
    for (const x of results) lines.push('| ' + x.id + ' | ' + (x.status === 'RESOLVED' ? '✅ RESOLVED' : '🔴 STILL_PRESENT') + ' | ' + (x.line ? x.file + ':' + x.line : (x.file === '(any)' ? '(已消失)' : x.file)) + ' | ' + x.disposition + ' | ' + x.blocking + ' |');
    lines.push('');
  }
  if (blockingNow.length) {
    lines.push('## 当前仍阻断的项（' + blockingNow.length + '）\n'); lines.push('| ruleId | 位置 | 归宿 | 证据 |'); lines.push('| --- | --- | --- | --- |');
    for (const f of blockingNow) lines.push('| ' + f.ruleId + ' | ' + f.file + (f.line ? ':' + f.line : '') + ' | ' + f.disposition + ' | `' + f.evidence + '` |');
    lines.push('');
  }
  lines.push('_诚实声明：verify 只重扫+跑测试，不证明“修对了”，只证明“目标项在当前扫描里消失且测试通过”。残留 finding 可能仍在（recall≈60%）。_');
  const report = lines.join('\n') + '\n';

  const json = {
    verb: 'verify', exitCode, headline, verdict, blockingNow: blockingNow.length,
    test: testResult, targets: results.length ? results : undefined,
    coverage: r.coverage, scanned: r.stats.scanned
  };
  return { exitCode, report, json };
}

module.exports = { verify, detectTestCmd, EX };
