'use strict';
/**
 * bundle.js —— 出口③：把 scan 出的 findings 转成"可直接喂给任意 AI（含 OpenCode 免费模型）"的修复包。
 * 铁律（W2 §12.5 / §13.2 锁定）：
 *   - 全程离线：本模块只做 fs 读 + 往 <repo>/.galamoth/bundles/ 写，**不联网、不改任何被跟踪源文件**；
 *   - 只给 FIXABLE_CANDIDATE 生成修复包（有测试兜底可验证）；LEAK/CVE/NO_RED 等只列"需人工"，不生成 autofix 包；
 *   - 每个 bundle 必带：精确行切片（不是整文件）+ 验证命令 + 禁改红线（AGENTS.md）；
 *   - 瘦身（§13.2）：--unit=1 每条一个包；--unit=file 同文件 ≤3 条一组；--unit=class 同类一组。默认 file。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const apisig = require('./apisig');  // 衔接点②：--unit=class 只读接口/DTO 签名附录
const { loadBaseline, annotateRatchet, fingerprintOf } = require('./baseline');

const CONTEXT_LINES = 6;   // 切片上下各 6 行
const MAX_PER_FILE = 3;    // --unit=file 每组最多 3 条（§13.2：同文件同类 1–3 条）

// 只有这些归宿才生成"自动修复包"；其余进 manual 列表
const AUTOFIX_DISPOSITIONS = new Set(['FIXABLE_CANDIDATE']);

function shortId(ruleId, file, line) {
  return crypto.createHash('sha256').update(ruleId + '|' + file + '|' + line).digest('hex').slice(0, 10);
}

// 探测验证命令（只生成字符串，不执行）
function detectVerifyCmd(repoRoot, baseClass, testClass) {
  const t = testClass || (baseClass ? baseClass + 'Test' : '*Test');
  if (fs.existsSync(path.join(repoRoot, 'pom.xml'))) {
    return 'mvn -q -DfailIfNoTests=false -Dtest=' + t + ' test';
  }
  if (fs.existsSync(path.join(repoRoot, 'build.gradle')) || fs.existsSync(path.join(repoRoot, 'build.gradle.kts'))) {
    return 'gradle -q test --tests "*.' + t + '"';
  }
  if (fs.existsSync(path.join(repoRoot, 'package.json'))) return 'npm test -- ' + (baseClass || '');
  if (fs.existsSync(path.join(repoRoot, 'go.mod'))) return 'go test ./...';
  return 'echo "NO_TEST_CMD_CONFIGURED：请在 AGENTS.md 里手工填本仓库的测试命令"';
}

// 读文件行（缓存）
function readLines(repoRoot, rel, cache) {
  if (cache[rel]) return cache[rel];
  try { cache[rel] = fs.readFileSync(path.join(repoRoot, rel), 'utf8').split(/\r?\n/); }
  catch (e) { cache[rel] = []; }
  return cache[rel];
}

// 生成某条 finding 的精确切片（带真实行号前缀）
function makeSlice(repoRoot, f, cache) {
  const lines = readLines(repoRoot, f.file, cache);
  const ln = f.line && f.line > 0 ? f.line : 1;
  const from = Math.max(1, ln - CONTEXT_LINES);
  const to = Math.min(lines.length, ln + CONTEXT_LINES);
  const rows = [];
  for (let i = from; i <= to; i++) {
    const mark = i === ln ? ' >>' : '   ';
    rows.push(String(i).padStart(5, ' ') + mark + ' | ' + (lines[i - 1] === undefined ? '' : lines[i - 1]));
  }
  return { from, to, targetLine: ln, text: rows.join('\n') };
}

function baseClassOf(file) {
  const b = path.basename(file).split('.')[0];
  return b.replace(/(Dao|Repository|Repo|Impl|Service|Controller|Client)$/, '') || b;
}

/**
 * @param {string} repoRoot
 * @param {object} scanResult  scanRepo() 的返回
 * @param {object} opts { unit: '1'|'file'|'class', onlyIds?:string[] }
 * @returns {{ok, bundles, manual, agentsMd, manifest, writtenFiles}}
 */
function buildBundles(repoRoot, scanResult, opts = {}) {
  const unit = ['1', 'file', 'class'].includes(opts.unit) ? opts.unit : 'file';
  const findings = (scanResult.findings || []).filter(f => f.disposition !== 'SKIPPED' && f.ruleId !== 'scan-skip');
  const cache = {};

  // —— 棘轮计数（§13.8）：加载基线，给每条挂 f.ratchet={fp,index,baseCount,curCount,bucket} ——
  // 无基线文件 → 全 bucket=new（安全默认，老仓库第一次 scan 前的状态）；有基线 → 第 index 次出现超过 baseCount 才算 new。
  const baseline = loadBaseline(repoRoot);
  const annAll = annotateRatchet(findings, baseline);      // 与 findings 同序同长
  const annOf = new Map(); findings.forEach((f, i) => annOf.set(f, annAll[i]));

  // eligible 仍按【原对象引用】判断（onlySet 来自 dispose/scan 的原对象），命中后换成带 ratchet 的副本
  const _allowAny = !!opts.allowAnyDisposition;
  const eligibleRaw = findings.filter(f => _allowAny ? (!opts.onlySet || opts.onlySet.has(f)) : (AUTOFIX_DISPOSITIONS.has(f.disposition) && (!opts.onlySet || opts.onlySet.has(f))));
  const eligible = eligibleRaw.map(f => annOf.get(f));
  const manual = _allowAny ? [] : annAll.filter(f => !AUTOFIX_DISPOSITIONS.has(f.disposition));

  // 分组
  const groups = [];
  if (unit === '1') {
    for (const f of eligible) groups.push([f]);
  } else if (unit === 'file') {
    const byFile = {};
    for (const f of eligible) (byFile[f.file] = byFile[f.file] || []).push(f);
    for (const k of Object.keys(byFile)) {
      const arr = byFile[k];
      for (let i = 0; i < arr.length; i += MAX_PER_FILE) groups.push(arr.slice(i, i + MAX_PER_FILE));
    }
  } else { // class —— 同类一组，组内按 指纹→行号 排序，让同结构命中相邻、出现序号 index 连续（棘轮可见）
    const byCls = {};
    for (const f of eligible) { const c = baseClassOf(f.file); (byCls[c] = byCls[c] || []).push(f); }
    for (const k of Object.keys(byCls)) {
      const arr = byCls[k].slice().sort((a, b) => {
        const fa = fingerprintOf(a), fb = fingerprintOf(b);
        if (fa !== fb) return fa < fb ? -1 : 1;
        return (a.line || 0) - (b.line || 0);
      });
      // §13.2 瘦身：同类也按 MAX_PER_FILE 切，避免把不相关的塞进一个包
      for (let i = 0; i < arr.length; i += MAX_PER_FILE) groups.push(arr.slice(i, i + MAX_PER_FILE));
    }
  }

  // 规则修复方向（从 references/处置指引 + ruleId 映射，静态文本，不联网）
  const FIX_HINT = {
    'sqli-concat': '把字符串拼接的 SQL 改为参数化：PreparedStatement + `?` 占位符，`stmt = conn.prepareStatement("SELECT ... WHERE name=?"); stmt.setString(1, name);`。不要拼接用户输入进 SQL 文本。',
    'xxe': '禁用外部实体：DocumentBuilderFactory 设 `setFeature("http://apache.org/xml/features/disallow-doctype-decl", true)` 等。',
    'deserialization': '不要反序列化不可信数据；用白名单 ObjectInputFilter 或改用 JSON。'
  };

  const bundles = groups.map((arr, gi) => {
    const primary = arr[0];
    const base = baseClassOf(primary.file);
    const testClass = path.basename(primary.file).replace(/\.[^.]+$/, '') + 'Test';
    const id = arr.length === 1 ? shortId(primary.ruleId, primary.file, primary.line) : 'grp-' + shortId(primary.file, gi, 0);
    const items = arr.map(f => {
      const slice = makeSlice(repoRoot, f, cache);
      const rc = f.ratchet || null;
      return {
        ruleId: f.ruleId, file: f.file, line: f.line, severity: f.severity, disposition: f.disposition,
        evidence: f.evidence, slice,
        // 棘轮可见性：同指纹第几次出现 / 基线里有几份 / 本条是 legacy 还是 new
        ratchet: rc ? { fp: rc.fp.slice(0, 16), index: rc.index, baseCount: rc.baseCount, curCount: rc.curCount, bucket: rc.bucket } : null
      };
    });
    const verifyCmd = detectVerifyCmd(repoRoot, base, testClass);
    let _api = null, _apiMd = '', _dtos = [];
    if (unit === 'class') {
      try {
        const full = apisig.collectApiSignatures(repoRoot, [base]);
        _api = full.classes; _dtos = full.dtos || [];
        _apiMd = apisig.renderApiAppendix(repoRoot, [base]).md;
      } catch (e) { _api = []; _apiMd = ''; }
    }
    const hint = arr.map(f => FIX_HINT[f.ruleId]).filter(Boolean)[0] || '按 ruleId 处置指引修复，保持最小改动。';
    const filesTouched = [...new Set(arr.map(f => f.file))];
    return { id, unit, groupSize: arr.length, primaryRule: primary.ruleId, baseClass: base, filesTouched, items, verifyCmd, fixHint: hint, apiAppendix: _api, apiMd: _apiMd, dtos: _dtos };
  });

  // AGENTS.md（禁改红线）—— OpenCode 每次运行自动读仓库根 AGENTS.md
  const agentsMd = buildAgentsMd(scanResult);

  // 棘轮汇总（§13.8）
  let rcLegacy = 0, rcNew = 0;
  for (const f of annAll) { if (!f.ratchet) continue; if (f.ratchet.bucket === 'legacy') rcLegacy++; else rcNew++; }

  // manifest
  const manifest = {
    tool: 'galamoth', phase: 'bundle(出口③)', generatedAt: new Date().toISOString(),
    offline: true, sourceFilesModified: 0, unit,
    baseline: baseline ? { loaded: true, base_ref: baseline.base_ref, expires_at: baseline.expires_at, fingerprints: Object.keys(baseline.entries).length } : { loaded: false },
    summary: { eligible: eligible.length, manual: manual.length, bundleCount: bundles.length, ratchetLegacy: rcLegacy, ratchetNew: rcNew, apiAppendix: unit === 'class' },
    bundles: bundles.map(b => ({
      id: b.id, rule: b.primaryRule, files: b.filesTouched, lines: b.items.map(i => i.line), verifyCmd: b.verifyCmd,
      ratchet: b.items.map(i => i.ratchet ? i.ratchet.bucket + '#' + i.ratchet.index + '/' + i.ratchet.curCount : 'n/a')
    })),
    manual: manual.map(f => ({ ruleId: f.ruleId, file: f.file, line: f.line, disposition: f.disposition, why: manualWhy(f) }))
  };

  return { ok: true, unit, bundles, manual, agentsMd, manifest, ratchet: { baselineLoaded: !!baseline, legacy: rcLegacy, fresh: rcNew } };
}

function manualWhy(f) {
  switch (f.disposition) {
    case 'LEAK': return '密钥泄露：工具不自动改，必须人轮换凭据 + 清 git 历史（见 references/处置指引.md）';
    case 'CVE_DEPENDENCY': return '依赖漏洞：给升级草稿不自动升（破坏性变更需人决策）';
    case 'NO_RED_BASELINE': return '无测试守护：修了无法自动验证，先补复现测试或挂 baseline';
    case 'FLAKY_BASELINE': return 'flaky 基线：先稳定测试再谈修';
    case 'SUPPRESSED': return '已豁免：不处理';
    case 'STYLE': return '风格问题：不阻断，可选修';
    default: return '非自动修复类：交人工';
  }
}

// 把单个 bundle 渲染成人/AI 都能读的 prompt 包
function renderBundleMd(b) {
  const L = [];
  L.push('# galamoth 修复包 ' + b.id + '（unit=' + b.unit + '，' + b.groupSize + ' 条）');
  L.push('_离线生成 · 只改下列精确行 · 改完必须跑验证命令 · 不达标就回滚_\n');
  L.push('## 任务');
  L.push('修复以下 ' + b.groupSize + ' 处问题，**只许改这些文件的这些行附近**，其余代码一行不动。\n');
  b.items.forEach((it, i) => {
    L.push('### ' + (i + 1) + '. ' + it.ruleId + ' @ ' + it.file + ':' + it.line + '（' + it.severity + ' / ' + it.disposition + '）');
    L.push('证据：`' + it.evidence + '`');
    L.push('精确切片（>> 为问题行）：');
    L.push('```'); L.push(it.slice.text); L.push('```');
  });
  L.push('## 修复方向'); L.push(b.fixHint + '\n');
  L.push('## 验证命令（改完必须跑，绿了才算修好）');
  L.push('```'); L.push(b.verifyCmd); L.push('```\n');
  if (b.unit === 'class' && b.apiAppendix) {
    if (b.apiMd) {
      // 完整契约：类自身方法+字段 / implements 接口方法 / 直接引用 DTO 字段（衔apy点②真机版）
      L.push('## 接口 / DTO 签名附录（🔒 READ-ONLY，衔接点②）');
      L.push(b.apiMd);
    } else {
      L.push('## 接口 / DTO 签名附录（🔒 READ-ONLY，衔接点②）');
      L.push('_下面是本修复类直接引用到的对外契约。**只能按签名调用，禁止改参数/返回类型/接口方法**。必须改契约 = 修复方向错了，输出 `CANNOT_FIX_SAFELY`。_');
      if (!b.apiAppendix.length) L.push('（未抽到 public 方法签名——实现可能在父类/接口，勿臆造。）');
      for (const c of b.apiAppendix) {
        L.push('### `' + c.kind + ' ' + c.name + '` @ ' + c.file + ':' + c.line + ' 🔒READ-ONLY');
        if (c.extends) L.push('- extends ' + c.extends);
        if (c.implements) L.push('- implements ' + c.implements);
        (c.methods || []).forEach(m => L.push('  - `' + m + '`'));
      }
    }
    L.push('');
  }
  L.push('## 禁改红线');
  L.push('- 不许改任何 `*Test.java` / `*Tests.java` / `*Spec.java` / `src/test/**` 测试文件');
  L.push('- 不许新增 / 升级 / 删除任何依赖（pom.xml / build.gradle 不动）');
  L.push('- 不许改本 bundle 未列出的文件');
  L.push('- 改动保持最小：只把问题行改对，不顺手重构');
  L.push('- 如果无法在保持测试绿的前提下修复：不要硬改，输出 `CANNOT_FIX_SAFELY: <原因>`');
  return L.join('\n');
}

function buildAgentsMd(scanResult) {
  const L = [];
  L.push('# AGENTS.md —— galamoth 自动修复红线（由 galamoth fix --bundle 生成）');
  L.push('');
  L.push('你是一个**最小改动**修复代理。在本仓库执行修复时必须遵守：');
  L.push('');
  L.push('1. **只改 galamoth bundle 指出的文件与行**，其余文件一行不动。');
  L.push('2. **绝不修改测试**（`*Test.java` / `*Tests.java` / `*Spec.java` / `src/test/**`）——测试是判卷标准，不是被改对象。');
  L.push('3. **绝不新增 / 升级 / 删除依赖**（pom.xml / build.gradle / package.json 依赖不动）。');
  L.push('4. 改完**必须运行 bundle 里给的验证命令**，全绿才算完成。');
  L.push('5. 若无法在测试全绿前提下修复，**不要硬改**，输出 `CANNOT_FIX_SAFELY: <原因>` 并退出。');
  L.push('6. 不联网、不执行被修仓库之外的命令、不删文件、不强推。');
  L.push('7. **只读契约**：bundle 里标注 🔒READ-ONLY 的接口 / DTO 签名只能调用不能修改；修复需要改它们时输出 `CANNOT_FIX_SAFELY`。');
  L.push('');
  L.push('<!-- generated-by: galamoth ' + (scanResult.scanRoot || '') + ' -->');
  return L.join('\n');
}

// 落盘：只写 .galamoth/bundles/（gitignore），不碰任何被跟踪源文件
function writeBundles(repoRoot, built) {
  const dir = path.join(repoRoot, '.galamoth', 'bundles');
  fs.mkdirSync(dir, { recursive: true });
  const written = [];
  const mp = path.join(dir, 'manifest.json');
  fs.writeFileSync(mp, JSON.stringify(built.manifest, null, 2) + '\n'); written.push('manifest.json');
  const ap = path.join(dir, 'AGENTS.md');
  fs.writeFileSync(ap, built.agentsMd + '\n'); written.push('AGENTS.md');
  for (const b of built.bundles) {
    const p = path.join(dir, b.id + '.md');
    fs.writeFileSync(p, renderBundleMd(b) + '\n'); written.push(b.id + '.md');
  }
  return { dir, written };
}

module.exports = { buildBundles, writeBundles, renderBundleMd, buildAgentsMd, detectVerifyCmd, AUTOFIX_DISPOSITIONS };
