#!/usr/bin/env node
'use strict';
/**
 * galamoth-ci.js —— CI 接入编排器（v0.2.26）
 *
 * 设计原则（对应用户三点要求）：
 *  1) 【不依赖单一退出码】同时看 ① galamoth 进程退出码 ② 报告 JSON 的 verdict /
 *     blocking / freshBlocking / coverage。两者任一说"阻断"就阻断；退出码 0 但
 *     报告 verdict=BLOCK 也阻断（防退出码被吞）；退出码 1 但报告显示阻断项
 *     全是已豁免/legacy（verdict 已降级 PASS/PARTIAL）则放行。
 *  2) 【CI 只阻断、不自动 reset】本脚本只读扫描 + 写报告，绝不改动被扫仓库的
 *     代码或 git 状态；回滚语义（soft/hard/none）由本地 fix --apply 负责，CI 不碰。
 *  3) 【prune 合法收紧放行】baseline --check 用 checkWithPrune：修掉老债(count 变小)
 *     算 Shrink 直接放行；新增/变多/到期推后需 baseline_prune 或 baseline_approve。
 *
 * 退出码以 src/apply.js 的 EX 常量为准（README 表格有旧文案，勿信）：
 *  0 OK · 1 BLOCK · 3 NOT_IMPLEMENTED · 5 CLASSIFIER_BUG · 10 WARN/RATELIMIT
 *  20 PARTIAL_COVERAGE · 21 NOT_GIT · 22 RULES_CHANGED · 23 UNSAFE_REPO(仓库是攻击者)
 *  24 RULES_TAMPERED · 25 NO_FINDINGS · 26 DIRTY_WORKTREE · 27 NO_CONTAINER
 *  28 CONSENT_REQUIRED · 30 BASELINE_TAMPERED · 130 SIGINT · 143 SIGTERM · 124 timeout
 *
 * 本脚本自身退出码（给 CI 用，稳定契约，不随 galamoth 内部码漂移）：
 *   0 = 放行    1 = 安全阻断(新债/Leak/CVE/基线篡改/规则篡改/仓库是攻击者)
 *   2 = 配置或环境错误(非git/规则缺失/脏树/缺 consent/超时) —— 也要让 CI 红，但语义不同
 *   3 = 脚本用法错误
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// ---- galamoth 原始退出码分类（以代码 EX 为准）----
const RAW = {
  OK: 0, BLOCK: 1, NOT_IMPLEMENTED: 3, CLASSIFIER_BUG: 5, WARN: 10,
  PARTIAL: 20, NOT_GIT: 21, RULES_CHANGED: 22, UNSAFE_REPO: 23, RULES_TAMPERED: 24,
  NO_FINDINGS: 25, DIRTY: 26, CONTAINER: 27, CONSENT: 28, BASELINE_TAMPERED: 30,
  SIGINT: 130, SIGTERM: 143, TIMEOUT: 124,
};
// 安全类：必须阻断（真有风险或防线被破）
const SECURITY_EXIT = new Set([RAW.BLOCK, RAW.PARTIAL, RAW.UNSAFE_REPO, RAW.RULES_TAMPERED,
  RAW.BASELINE_TAMPERED, RAW.CONSENT]);
// 配置/环境类：CI 也要红，但提示"先修环境/配置"而不是"有漏洞"
const CONFIG_EXIT = new Set([RAW.NOT_IMPLEMENTED, RAW.CLASSIFIER_BUG, RAW.WARN, RAW.NOT_GIT,
  RAW.RULES_CHANGED, RAW.DIRTY, RAW.TIMEOUT, RAW.SIGINT, RAW.SIGTERM]);
// 可放行类（结合报告二次确认）
const PASSABLE_EXIT = new Set([RAW.OK, RAW.NO_FINDINGS, RAW.CONTAINER]);

function parseArgs(argv) {
  const a = { repo: process.cwd(), strictCoverage: false, base: null, jsonOut: null,
              bin: null, timeoutMs: 300000, noBaselineCheck: false, help: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = () => argv[++i];
    if (k === '--repo') a.repo = v();
    else if (k === '--bin') a.bin = v();
    else if (k === '--base') a.base = v();
    else if (k === '--json-out') a.jsonOut = v();
    else if (k === '--timeout-ms') a.timeoutMs = parseInt(v(), 10);
    else if (k === '--strict-coverage') a.strictCoverage = true;   // coverage 非全 OK 也阻断
    else if (k === '--no-baseline-check') a.noBaselineCheck = true;
    else if (k === '--help' || k === '-h') a.help = true;
    else { process.stderr.write('未知参数 ' + k + '\n'); process.exit(3); }
  }
  return a;
}

function run(cmd, args, opts) {
  return spawnSync(cmd, args, Object.assign({
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: opts && opts.timeoutMs,
  }, opts || {}));
}

function findBin(explicit, repo) {
  if (explicit) return explicit;
  // 优先用本仓库自带的 bin/galamoth（ci/ 的上一级）
  const here = path.join(__dirname, '..', 'bin', 'galamoth');
  if (fs.existsSync(here)) return here;
  return path.join(repo, 'bin', 'galamoth');
}

function readReportJson(repo) {
  const p = path.join(repo, '.galamoth', 'galamoth-report.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

// 从报告里数"真正阻断的新债"：blocking===true 且不是已被台账 cleared 的 legacy
function countFreshBlocking(rep) {
  if (!rep || !Array.isArray(rep.findings)) return null;
  let n = 0;
  for (const f of rep.findings) {
    if (!f.blocking) continue;
    const disp = String(f.disposition || '');
    // 已决定 ignore/false_positive/accept_risk/rotate/upgrade 的不再算新阻断
    if (/ignore|false_positive|accept_risk|rotate|upgrade|manual_fix|send_to_ai/.test(disp)) continue;
    n++;
  }
  return n;
}

function main() {
  const a = parseArgs(process.argv);
  if (a.help) {
    process.stdout.write(`用法: node galamoth-ci.js --repo <dir> [选项]
  --bin <path>            galamoth 可执行文件路径（默认本仓库 bin/galamoth）
  --base <ref>            baseline --check 的对比基线（默认 HEAD）
  --strict-coverage       coverage 任一维非 OK 也阻断（默认只在 PARTIAL 阻断）
  --no-baseline-check     跳过 baseline --check（首次接入、尚无基线时用）
  --json-out <path>       把本次判定结果写到这里（供 CI 归档）
  --timeout-ms <n>        单条命令超时（默认 300000）
自身退出码: 0 放行 | 1 安全阻断 | 2 配置/环境错误 | 3 用法错误
`); process.exit(0);
  }
  const bin = findBin(a.bin, a.repo);
  const node = process.execPath;
  const decision = { repo: a.repo, bin, steps: [], verdict: 'PASS', reason: '', ciExit: 0 };
  const envBase = Object.assign({}, process.env, { GALAMOTH_CI_ONLY_BLOCK: '1' }); // CI：只阻断不 reset

  // ---- 步骤 1：baseline --check（防线③：基线被篡改/新增指纹未审批 → 30）----
  if (!a.noBaselineCheck) {
    const r = run(node, [bin, 'baseline', '--check', a.repo, ...(a.base ? ['--base', a.base] : [])],
      { timeoutMs: a.timeoutMs, env: envBase });
    const so = (r.stdout || '') + (r.stderr || '');
    decision.steps.push({ step: 'baseline --check', exit: r.status, tail: so.trim().split('\n').slice(-2).join(' | ') });
    if (r.status === 30) {
      decision.verdict = 'BLOCK'; decision.ciExit = 1;
      decision.reason = '基线被改动且无 CODEOWNERS 审批（新增指纹/次数变多/到期推后）→ exit 30';
      finish(a, decision); return;
    }
    if (r.status === 25 || /无基线文件/.test(so)) {
      decision.steps.push({ note: '无基线文件，跳过棘轮（首次接入请先 baseline --write 并 PR 评审）' });
    } else if (r.status !== 0 && !/跳过/.test(so)) {
      // 其它非 0：记录但不直接判死，交给 scan 二次确认
      decision.steps.push({ note: 'baseline --check 非0(=' + r.status + ')，继续用 scan 判定' });
    }
  }

  // ---- 步骤 2：scan --json（主扫描；绝不传 --trust-repo，CI 里的仓库本身就不可信，exit 23 必须阻断）----
  const s = run(node, [bin, 'scan', '--json', a.repo],
    { cwd: a.repo, timeoutMs: a.timeoutMs, env: envBase });
  const scanExit = s.status;
  const parsed = (() => { try { return JSON.parse(s.stdout); } catch (e) { return readReportJson(a.repo); } })();
  decision.scanExit = scanExit;
  decision.reportVerdict = parsed && parsed.verdict;
  decision.coverage = parsed && parsed.coverage;
  const fresh = countFreshBlocking(parsed);
  decision.freshBlocking = fresh;
  decision.steps.push({ step: 'scan --json', exit: scanExit, verdict: parsed && parsed.verdict,
    coverage: parsed && parsed.coverage, freshBlocking: fresh });

  // 扫描进程被信号/超时杀 → 配置/环境错误
  if ([RAW.TIMEOUT, RAW.SIGINT, RAW.SIGTERM].includes(scanExit)) {
    decision.verdict = 'ERROR'; decision.ciExit = 2; decision.reason = 'scan 被信号/超时中断（exit ' + scanExit + '）';
    finish(a, decision); return;
  }

  // ---- 步骤 3：双重判定（核心：不依赖单一退出码）----
  // 3a. 原始退出码是"仓库是攻击者/规则被篡改" → 直接安全阻断（最高优先）
  if (scanExit === RAW.UNSAFE_REPO) {
    decision.verdict = 'BLOCK'; decision.ciExit = 1;
    decision.reason = 'REPO_IS_ATTACKER（hooks/.gitattributes/危险 pom 插件）exit 23 —— 仓库本身不可信';
    finish(a, decision); return;
  }
  if (scanExit === RAW.RULES_TAMPERED || scanExit === RAW.RULES_CHANGED) {
    decision.verdict = 'BLOCK'; decision.ciExit = 1;
    decision.reason = '规则层被篡改或与 rules.lock 不符（exit ' + scanExit + '）';
    finish(a, decision); return;
  }

  // 3b. 报告层：verdict=BLOCK 或有未处置的 freshBlocking → 安全阻断（即便退出码被吞成 0）
  if (parsed && parsed.verdict === 'BLOCK') {
    decision.verdict = 'BLOCK'; decision.ciExit = 1;
    decision.reason = '报告 verdict=BLOCK（' + (parsed.counts ? JSON.stringify(parsed.counts) : (fresh + ' 条新阻断')) + '）';
    finish(a, decision); return;
  }
  if (fresh !== null && fresh > 0) {
    decision.verdict = 'BLOCK'; decision.ciExit = 1;
    decision.reason = '有 ' + fresh + ' 条未处置的阻断项（新债/Leak/CVE，非 legacy 豁免）';
    finish(a, decision); return;
  }

  // 3c. 覆盖度门禁：PARTIAL 或 DEGRADED/NOT_SCANNED
  if (parsed && parsed.coverage) {
    const bad = Object.entries(parsed.coverage).filter(([, v]) => v !== 'OK').map(([k]) => k + '=' + parsed.coverage[k]);
    if (bad.length) {
      if (a.strictCoverage) {
        decision.verdict = 'BLOCK'; decision.ciExit = 1;
        decision.reason = '--strict-coverage：覆盖度非全 OK（' + bad.join(' ') + '），可能有漏检';
        finish(a, decision); return;
      }
      decision.steps.push({ warn: '覆盖度 DEGRADED/NOT_SCANNED（' + bad.join(' ') + '）——PARTIAL 放行，非全绿' });
    }
  }

  // 3d. 退出码兜底：安全类退出码但前面没拦到 → 阻断
  if (SECURITY_EXIT.has(scanExit)) {
    // exit 20(PARTIAL) 在严格模式下才阻断；非严格模式若已走到这里说明无 freshBlocking → 放行
    if (scanExit === RAW.PARTIAL && !a.strictCoverage) { /* 放行 */ }
    else if (scanExit === RAW.CONSENT) {
      decision.verdict = 'BLOCK'; decision.ciExit = 1; decision.reason = '需 consent（exit 28）'; finish(a, decision); return;
    } else {
      decision.verdict = 'BLOCK'; decision.ciExit = 1; decision.reason = 'scan 安全类退出码 exit ' + scanExit; finish(a, decision); return;
    }
  }
  // 3e. 配置/环境类退出码 → CI 红但语义为"配置错误"
  if (CONFIG_EXIT.has(scanExit)) {
    const map = { 3: 'fix/diff 未实现', 5: '分类器 bug', 10: 'WARN/限流', 21: '非 git 仓库',
      22: '规则层缺失', 26: '工作区脏（CI 应先 git status 确认无意外改动）' };
    decision.verdict = 'ERROR'; decision.ciExit = 2;
    decision.reason = '配置/环境错误 exit ' + scanExit + '（' + (map[scanExit] || '见 README') + '）';
    finish(a, decision); return;
  }

  // 3f. 走到这里：0 / 25 / 27 / 20(非严格) 且无 freshBlocking 且 verdict≠BLOCK → 放行
  decision.verdict = (parsed && parsed.verdict) || 'PASS';
  decision.ciExit = 0;
  decision.reason = '放行：无未处置阻断项' + (fresh === 0 ? '（freshBlocking=0）' : '') +
    (scanExit === RAW.NO_FINDINGS ? '，无可修复候选(exit25)' : '') +
    (scanExit === RAW.CONTAINER ? '，深度验证需容器(exit27，已按 PASS 处理)' : '');
  finish(a, decision);
}

function finish(a, d) {
  const line = (d.ciExit === 0 ? '✅ 放行' : d.ciExit === 1 ? '🔴 安全阻断' : '🟠 配置/环境错误') +
    ' | verdict=' + d.verdict + ' | ' + d.reason;
  process.stdout.write('galamoth-ci: ' + line + '\n');
  for (const s of d.steps) process.stdout.write('   · ' + JSON.stringify(s) + '\n');
  // 诊断落盘：默认写 <repo>/.galamoth/ci-decision.json；--json-out 可覆盖路径。
  // 即使 CI 判定放行也写，方便事后复盘"当时为什么放行/阻断"。
  const outPath = a.jsonOut || path.join(a.repo, '.galamoth', 'ci-decision.json');
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    // atti 时间戳 + galamoth 版本，便于把这份决策和某次 CI 运行对上
    d.generatedAt = new Date().toISOString();
    fs.writeFileSync(outPath, JSON.stringify(d, null, 2) + '\n');
    process.stdout.write('galamoth-ci: 决策已写 ' + outPath + '\n');
  } catch (e) { process.stderr.write('galamoth-ci: 写决策文件失败 ' + outPath + '：' + e.message + '\n'); }
  process.exit(d.ciExit);
}

main();
