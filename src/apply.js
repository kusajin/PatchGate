'use strict';
// galamoth fix --apply —— 出口②：把 bundle 交给修复引擎（OpenCode 免费模型 / 注入的 fixer），
// 改完**只认 verify 的裁决**：BLOCK→PASS 且测试绿 → 接受(commit)；否则 git 回滚。
// 不信任 AI 的“我改好了”。离线可 --dry-run。绝不自己上网（网络只发生在 opencode 引擎内）。
const { execSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { scanRepo } = require('./scan');
const { buildBundles, writeBundles } = require('./bundle');
const { verify } = require('./verify');
const { g0Probe } = require('./g0');

const EX = { OK: 0, BLOCK: 1, FIX_ENV_UNAVAILABLE: 2, NOT_IMPLEMENTED: 3, FIX_ROLLED_BACK: 4, NO_FINDINGS: 25, DIRTY_WORKTREE: 26 };

function git(repoRoot, args) {
  const r = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

// 默认引擎：调用 opencode（headless 必须 --auto，否则权限询问会永久挂起）
function opencodeFixer(opts) {
  const model = opts.model || 'opencode/big-pickle';
  return function runOpenCode(repoRoot, bundleMdPath, timeoutMs) {
    const prompt = '按 ' + bundleMdPath + ' 与同目录 AGENTS.md 的红线修复。只改指定行，绝不改测试/依赖，改完跑验证命令。';
    const args = ['run', prompt, '--dir', repoRoot, '--model', model, '--auto', '--format', 'json'];
    const r = spawnSync('opencode', args, { cwd: repoRoot, encoding: 'utf8', timeout: timeoutMs || 180000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 40 * 1024 * 1024 });
    if (r.error && (r.error.code === 'ENOENT' || /not found/i.test(String(r.error.message)))) {
      return { ok: false, env: true, detail: 'opencode 未安装或不在 PATH' };
    }
    if (r.status === null || /ETIMEDOUT|timeout/i.test(String(r.error && r.error.message))) {
      return { ok: false, env: true, detail: 'opencode 超时（外层 ' + (timeoutMs || 180000) + 'ms）' };
    }
    return { ok: r.status === 0, env: false, status: r.status, out: (r.stdout || '').slice(0, 4000) };
  };
}

/**
 * runApply(repoRoot, opts)
 *  opts: { unit:'1|file|class', engine:'opencode|none', model, testCmd, timeoutMs,
 *          dryRun:bool, rulesDir, trustRepo:bool, fixer:(repo,bundleMdPath,timeoutMs)=>{ok,env?,detail?} }
 *  返回 { exitCode, report, json }
 */
function runApply(repoRoot, opts = {}) {
  opts = Object.assign({ unit: 'file', engine: 'none', dryRun: false, trustRepo: false, timeoutMs: 180000 }, opts);
  const rulesDir = opts.rulesDir;
  const lines = ['# galamoth fix --apply — ' + repoRoot, '', '_改完只认 verify 裁决；不达标即 git 回滚；不信任 AI 自述_', ''];

  // 1) G0 安全闸
  const g0 = g0Probe(repoRoot, { trustRepo: opts.trustRepo });
  if (g0.code === 27) { /* 容器不可用：只读环境，继续但标注 */ lines.push('⚠ 容器/沙箱探测不可用（exit 27），继续但建议 Docker 内跑。'); }
  else if (g0.code !== 0) {
    return { exitCode: g0.code, report: '# apply 拒绝：G0 ' + g0.failureClass + '（exit ' + g0.code + '）\n', json: { verb: 'apply', g0Block: true, exitCode: g0.code, failureClass: g0.failureClass } };
  }

  // 2) 扫描 + 生成 bundle（只 FIXABLE_CANDIDATE）
  const scan = scanRepo(repoRoot, { rulesDir, suppressSet: new Set(), trustRepo: opts.trustRepo });
  if (scan.exitCode === 24 || scan.exitCode === 23) {
    return { exitCode: scan.exitCode, report: '# apply 拒绝：scan exit ' + scan.exitCode + '\n', json: { verb: 'apply', exitCode: scan.exitCode } };
  }
  const D = require('./dispose'); const st = D.loadDecisions(repoRoot);
  const cands = (scan.findings||[]).filter(f=>f.disposition!=='SKIPPED'&&f.ruleId!=='scan-skip'&&D.OPTIONS_FOR[f.disposition]);
  const km = D.buildKeyMap(cands); const only = new Set();
  const decFindings = cands.map(f=>{const g={...f}; const e=D.findDecisionFor(st,km.get(f),f); if(e&&e.decision==='send_to_ai'){g.userDecision=e; only.add(g);} return g;});
  const kmDec = D.buildKeyMap(decFindings);   // 与 cands 同序同键，供副本按 key 查
  const scanForBundle = { ...scan, findings: decFindings };
  // builtin 引擎：逐条试 plan()，只打包「真能单行消除」的条目（密钥/日志注入）；
  // sqli/cmdi/cve 等 builtin 修不了的 → 不写入文件，列进"需人工/AI"，避免它们让整包 verify 失败连累可修项
  let builtinManual = [];
  if (opts.engine === 'builtin') {
    const FX = require('./fixer');
    const keep = new Set(); const keepKeys = new Set(); builtinManual = [];
    for (let _i = 0; _i < decFindings.length; _i++) {
      const f = cands[_i];          // 原始对象：km/buildBundles 按对象身份匹配
      let line = '';
      try { line = (fs.readFileSync(path.join(repoRoot, String(f.file).replace(/^\.\//, '')), 'utf8').split('\n'))[(f.line || 1) - 1] || ''; } catch (_) {}
      let p1 = null; try { p1 = FX.plan(repoRoot, f.file, line, f.ruleId); } catch (_) {}
      const where = f.file + ':' + (f.line || 0);
      if (p1 && p1.ok && !p1.refused) { keep.add(f); keepKeys.add(km.get(f)); }
      else if (/sqli/.test(f.ruleId || '') && (() => {
        try {
          const SRX = require('./sqlrewrite');
          const all = fs.readFileSync(path.join(repoRoot, String(f.file).replace(/^\.\//, '')), 'utf8').split('\n');
          // 预检无测试兜底判断也在这里做（rewriteFile 内部会再查一次 findTest）
          const pl2 = SRX.planCrossLine(all, f.line || 1, f.ruleId);
          if (!pl2.ok) { if (!builtinManual.some(x=>x.at===where)) builtinManual.push({ rule: f.ruleId, at: where, disposition: f.disposition, why: pl2.why }); return false; }
          const tp = require('./fixer').findTest(repoRoot, f.file.replace(/^\.\//,''));
          if (!tp) { if (!builtinManual.some(x=>x.at===where)) builtinManual.push({ rule: f.ruleId, at: where, disposition: f.disposition, why: '无 *Test.java 测试兜底（跨行 sqli）' }); return false; }
          // 不落盘，只登记
          return true;
        } catch (_) { return false; }
      })()) { keep.add(f); keepKeys.add(km.get(f)); builtinManual = builtinManual.filter(x => x.at !== where); }
      else builtinManual.push({ rule: f.ruleId, at: where, disposition: f.disposition, why: (p1 && p1.refused && ((p1.newLines[0].match(/拒绝自动改写\[(.+?)\]/) || [])[1])) || (p1 && p1.why) || '无内置单行安全改写' });
    }
    opts = Object.assign({}, opts, { _keep: keep, _keepKeys: keepKeys });
    lines.push('## builtin 预检：可自动修 ' + keep.size + ' 条 · 需人工/AI ' + builtinManual.length + ' 条');
    for (const m of builtinManual) lines.push('- 不自动修 ' + m.rule + ' ' + m.at + ' → ' + m.why);
    lines.push('');
  }
  let _only = opts.onlyDecided ? only : null;
  if (opts._keepKeys && opts._keepKeys.size) {   // builtin：按 key 匹配（对象身份跨过滤会丢）
    const src = opts.onlyDecided ? decFindings : scan.findings;
    const srcKm = opts.onlyDecided ? kmDec : km;
    const keepSet = new Set((src || []).filter(f => opts._keepKeys.has(srcKm.get(f))));
    // 有处置台账时，builtin 可修集合必须与 send_to_ai 授权集合取交集；
    // 不能用 _keepKeys 覆盖 _only，否则会改未被授权或已标记人工/忽略的项。
    _only = opts.onlyDecided ? new Set([...keepSet].filter(f => only.has(f))) : keepSet;
  }
  const built = buildBundles(repoRoot, opts.onlyDecided ? scanForBundle : scan, { unit: opts.unit, onlySet: _only, allowAnyDisposition: !!opts._keep });
  const bundles = built.bundles || [];
  if (!bundles.length || (opts.engine === 'builtin' && opts._keep && !opts._keep.size && !opts.dryRun)) {
    const m = '# apply：没有可自动修复的候选（FIXABLE_CANDIDATE=0）。\n- 可自动修复的前提：有 `*Test.java` 且含 assert 的测试兜底。\n- 密钥/依赖/无测试项请走人工或 bundle 离线修。\n';
    const m2 = builtinManual.length ? m + '- builtin 无法单行安全修复：\n' + builtinManual.map(x => '  · ' + x.rule + ' ' + x.at + ' → ' + x.why).join('\n') + '\n请用 `galamoth fix --bundle` 生成修复包交 AI（prepareStatement），或用 dispose 标记后重跑。\n' : m;
    return { exitCode: EX.NO_FINDINGS, report: m2, json: { verb: 'apply', exitCode: EX.NO_FINDINGS, bundles: 0, manual: (built.manual || []).length, builtinManual } };
  }

  // 3) 落盘 bundle（.galamoth/bundles，gitignore）
  const w = writeBundles(repoRoot, built);

  // 4) 记录回滚点
  const head = git(repoRoot, ['rev-parse', 'HEAD']);
  const hasGit = head.status === 0 && head.out;

  // 5) dry-run / engine=none：只出计划，不改码
  if (opts.dryRun || opts.engine === 'none') {
    lines.push('## 运行计划（' + (opts.dryRun ? '--dry-run' : 'engine=none') + '，未改任何源文件）');
    lines.push('| bundle | 目标 | 验证命令 |'); lines.push('| --- | --- | --- |');
    for (const b of bundles) {
      const tgt = b.items.map(it => it.ruleId + '@' + path.basename(it.file) + ':' + it.line).join(', ');
      lines.push('| ' + b.id + ' | ' + tgt + ' | `' + b.verifyCmd + '` |');
    }
    lines.push(''); lines.push('把 `AGENTS.md` + `<id>.md` 交给任意 AI（OpenCode/元宝/Cursor）即可离线修；修完跑 `galamoth verify`。');
    return { exitCode: EX.OK, report: lines.join('\n') + '\n', json: { verb: 'apply', mode: 'plan', exitCode: EX.OK, bundles: bundles.length, bundleIds: bundles.map(b => b.id), manual: (built.manual || []).length, written: w.written } };
  }

  // 6) 真·应用：逐 bundle 修 → verify → 接受/回滚
  const fixer = opts.fixer || opencodeFixer(opts);
  const results = [];
  let anyEnvFail = false, anyApplied = false;
  for (const b of bundles) {
    let preDetail = null;
    const mdPath = path.join(w.dir, b.id + '.md');
    const ids = b.items.map(it => it.ruleId + '@' + path.basename(it.file));
    const files = Array.from(new Set(b.items.map(it => it.file)));
    const before = files.map(f => { try { return { f, h: require('crypto').createHash('sha256').update(fs.readFileSync(path.join(repoRoot, f))).digest('hex') }; } catch (_) { return { f, h: null }; } });

    let r;
    if (opts.engine === 'builtin') {
      const FX2 = require('./fixer');
      // v0.2.21：sqli 项先走跨行参数化改写（多行形态才改；单行/识别不了 → 不动，仍会被 verify 复扫拦）
      const SR = require('./sqlrewrite');
      const sqlDone = new Set();
      for (const it of b.items) {
        if (!/sqli/.test(it.ruleId || '')) continue;
        try {
          const rr = SR.rewriteFile(repoRoot, it.file, it.line || 1, it.ruleId);
          if (rr.changed) sqlDone.add(it.file + ':' + it.line);
        } catch (_) {}
      }
      // 单行通道：排除已被跨行改写处理的行 + 仍 refused 的 sqli 行（sqli 单行 builtin 一律 refuse）
      const safe = b.items.filter(it => {
        if (sqlDone.has(it.file + ':' + it.line)) return false;
        try {
          const lineStr = fs.readFileSync(path.join(repoRoot, it.file), 'utf8').split('\n')[(it.line || 1) - 1] || '';
          const pl = FX2.plan(repoRoot, it.file, lineStr, it.ruleId);
          if (!pl || !pl.ok || pl.refused) return false;
          // 若该行已被跨行改写器插入 galamoth 标记，fixItems 会跳过，这里也跳过
          return !/galamoth\s*(自动修复|拒绝自动改写)/.test(lineStr);
        } catch (_) { return false; }
      });
      r = FX2.fixItems(repoRoot, safe);       // changed 明细
      // 合并跨行改写的文件到 changed 集合（下面按 hash 比对，会自动发现）
      r.ok = r.changed.length > 0 || sqlDone.size > 0;
      preDetail = (r.detail || []).concat(sqlDone.size ? [{ at: 'sqli-crossline', status: '已改写', detail: sqlDone.size + ' 处跨行参数化' }] : []);
    } else r = fixer(repoRoot, mdPath, opts.timeoutMs);
    if (r && r.env) { anyEnvFail = true; results.push({ id: b.id, status: 'ENV_UNAVAILABLE', detail: r.detail }); continue; }

    // 文件有没有被改动
    const changed = before.filter(x => { try { return require('crypto').createHash('sha256').update(fs.readFileSync(path.join(repoRoot, x.f))).digest('hex') !== x.h; } catch (_) { return false; } }).map(x => x.f);
    if (!changed.length) { results.push({ id: b.id, status: 'NO_CHANGE', ids }); continue; }
    anyApplied = true;

    // verify 裁决前，先把 AI 的改动做成“候选提交”：verify 的 G0 要求干净工作区，
    // 且候选提交让回滚点明确（G0 已保证开始时树是干净的）。
    const pre = (git(repoRoot, ['rev-parse', 'HEAD']).out || '').trim();
    if (hasGit) { git(repoRoot, ['add', '--', ...changed]); git(repoRoot, ['commit', '-q', '-m', 'galamoth apply 候选: ' + ids.join(', ') + '（verify 裁决中）', '--no-verify']); }

    // 衔接点①：回滚语义。
    //  local 默认 soft  → git reset --soft <pre>：撤销候选提交，但把改动留在工作区/索引，方便人继续手动调；
    //  --rollback=hard  → git reset --hard <pre>：彻底还原到 apply 前（要求开始时工作区干净，G0 已保证）；
    //  CI / GALAMOTH_CI_ONLY_BLOCK=1 默认 none → 保留候选提交、只阻断，不自动 reset（交人/流水线决定）。
    const isCI = !!(process.env.CI && process.env.CI !== '0' && process.env.CI !== 'false') || process.env.GALAMOTH_CI_ONLY_BLOCK === '1';
    const rollbackMode = opts.rollback
      || process.env.GALAMOTH_ROLLBACK
      || (isCI ? 'none' : 'soft');
    // 执行回滚：返回实际采用的动作描述（写进报告，测试断言看它而不是看 hash）
    function doRollback() {
      if (!hasGit) { for (const f of changed) { try { git(repoRoot, ['checkout', '--', f]); } catch (e) {} } return 'checkout(files)'; }
      if (rollbackMode === 'hard') { git(repoRoot, ['reset', '-q', '--hard', pre]); return 'hard(彻底还原到 ' + pre.slice(0, 8) + ')'; }
      if (rollbackMode === 'none') { return 'none(CI只阻断,保留候选提交 ' + (git(repoRoot, ['rev-parse', 'HEAD']).out || '').trim().slice(0, 8) + ')'; }
      // soft（默认）
      git(repoRoot, ['reset', '-q', '--soft', pre]); return 'soft(HEAD~1保留改动,可继续调)';
    }

    // verify 裁决（重扫 + 测试，目标项按 ruleId@basename，忽略行号）
    const v = verify(repoRoot, { ids, testCmd: opts.testCmd, noTest: !!opts.noTest, trustRepo: opts.trustRepo, rulesDir });
    if (v.exitCode === EX.OK) {
      // 接受：保留候选提交，只改提交说明
      if (hasGit) git(repoRoot, ['commit', '-q', '--amend', '-m', 'galamoth apply: 修复 ' + ids.join(', ') + '（verify PASS, 测试 ' + (v.json && v.json.test && v.json.test.verdict ? v.json.test.verdict : 'SKIPPED') + '）', '--no-verify']);
      results.push({ id: b.id, status: 'ACCEPTED', ids, changed, verifyExit: 0, rollback: 'not-needed' });
    } else if (v.exitCode === EX.FIX_ENV_UNAVAILABLE) {
      // 测试环境不可用：按 rollbackMode 处理（exit 2，CI 应 retry 而非当失败）
      const rb = doRollback();
      anyEnvFail = true; results.push({ id: b.id, status: 'ENV_UNAVAILABLE_ROLLED_BACK', ids, changed, verifyExit: 2, detail: '测试环境不可用，' + rb, rollback: rb });
    } else {
      // 1（仍在）/4（测试失败）/26 等 → 按 rollbackMode 处理，不留假绿
      const rb = doRollback();
      results.push({ id: b.id, status: (rollbackMode === 'none' ? 'BLOCKED_CANDIDKEPT' : 'ROLLED_BACK'), ids, changed, verifyExit: v.exitCode, headline: v.json && v.json.headline, rollback: rb });
    }
    if (preDetail) { const last = results[results.length - 1]; if (last && last.id === b.id && last.status) last.preDetail = preDetail; }
  }

  // 7) 汇总退出码
  const accepted = results.filter(r => r.status === 'ACCEPTED').length;
  const rolled = results.filter(r => r.status === 'ROLLED_BACK' || r.status === 'ENV_UNAVAILABLE_ROLLED_BACK').length;
  // 衔接点①：CI/none 模式 verify 未通过 → 候选提交保留但必须阻断，绝不能掉到末尾 else 报 exit 0（假绿）
  const blockedKept = results.filter(r => r.status === 'BLOCKED_CANDIDKEPT').length;
  const noChange = results.filter(r => r.status === 'NO_CHANGE').length;
  let exitCode;
  if (!anyApplied && anyEnvFail) exitCode = EX.FIX_ENV_UNAVAILABLE;      // 2：环境挂了，CI retry
  else if (accepted && !rolled) exitCode = EX.OK;                        // 0：全绿
  else if (accepted && rolled) exitCode = EX.FIX_ROLLED_BACK;             // 4：部分没达标→转人工
  else if (rolled || blockedKept || noChange) exitCode = EX.FIX_ROLLED_BACK; // 4：回滚 / CI 保留候选但阻断 / 全零改动，均不假绿

  lines.push('## 应用结果');
  lines.push('| bundle | 结果 | verify exit | 回滚方式 | 改动文件 |'); lines.push('| --- | --- | --- | --- | --- |');
  for (const r of results) lines.push('| ' + r.id + ' | ' + r.status + ' | ' + (r.verifyExit == null ? '-' : r.verifyExit) + ' | ' + (r.rollback || '-') + ' | ' + ((r.changed || []).join(', ') || '-') + ' |');
  lines.push(''); lines.push('**汇总**：接受 ' + accepted + ' · 回滚 ' + rolled + ' · 零改动 ' + noChange + ' · 环境失败 ' + (anyEnvFail ? '有' : '无') + ' · CI保留候选 ' + blockedKept + ' → exit ' + exitCode);
  lines.push(''); lines.push('_回滚语义（衔接点①）：local 默认 `soft`=撤销候选提交但保留改动可继续调；`--rollback=hard`=彻底还原；CI/`GALAMOTH_CI_ONLY_BLOCK=1` 默认 `none`=只阻断、保留候选提交交人工。verify 不通过（漏洞仍在/测试失败）一律不保留“修复”。_');

  return { exitCode, report: lines.join('\n') + '\n', json: { verb: 'apply', exitCode, bundles: bundles.length, accepted, rolled, noChange, anyEnvFail, results, manual: (built.manual || []).length, builtinManual, blockedKept } };
}

module.exports = { runApply, EX };
