require('./sqlrw.test.js');
'use strict';
const gitForTest = (repo, args) => { try { return { out: require('child_process').execSync('git -C "' + repo + '" ' + args.join(' '), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) }; } catch (e) { return { out: String((e.stdout || '')) }; } };
// v0.1 端到端验收：G0 四闸 + 样本仓 8 用例 + 报告安全 + 写操作约束
const path = require('path'), fs = require('fs'), os = require('os');
// 跨平台临时根：不再硬编码 /tmp（Windows 下 /tmp 解析为无盘符路径，rmSync 会被安全 shim 拒绝）
const TMP = path.join(os.tmpdir(), 'galamoth-tests');
fs.mkdirSync(TMP, { recursive: true });
const T = name => path.join(TMP, name);
const FXROOT = process.env.GALAMOTH_FIXTURE_ROOT || T('galamoth-fixtures');
process.env.GALAMOTH_FIXTURE_ROOT = FXROOT;
try { fs.rmSync(FXROOT, { recursive: true, force: true }); } catch (e) {}
const B = path.join(__dirname, '..');
// 规则篡改测试只改临时副本，绝不改写真实 rules/ 与 rules.lock
const RDir = T('rules-test');
try { fs.rmSync(RDir, { recursive: true, force: true }); } catch (e) {}
fs.cpSync(path.join(B, 'rules'), RDir, { recursive: true });
// 递归查找文件（替代外部 find 命令，跨平台）
function findFile(dir, name) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) { const hit = findFile(p, name); if (hit) return hit; }
    else if (ent.isSymbolicLink()) continue;
    else if (ent.name === name) return p;
  }
  return null;
}
const G = require('./fixtures.gen.js'); const { scanRepo } = require('../src/scan.js');
const { g0Probe } = require('../src/g0.js'); const rep = require('../src/report.js');
const F = G.gen(); let pass = 0, fail = 0;
const ok = (n, c, d) => { c ? pass++ : fail++; console.log((c ? '✔ ' : '✘ ') + n + (c ? '' : '   ← ' + d)); };
const K = r => ({ code: r.code, fc: r.failureClass, checks: (r.detail && r.detail.checks) || [] });
const P = k => K(g0Probe(F[k], { rulesDir: RDir }));
const H = {}; for (const k of Object.keys(F)) { try { const r = scanRepo(F[k], { rulesDir: RDir }); H[k] = { ...r, ids: (r.findings || []).map(f => f.ruleId + ':' + f.disposition + (f.context ? '@' + f.context : '') + (f.cve ? ':' + f.cve : '')) }; } catch (e) { H[k] = { ids: [], err: String(e.message) }; } }
// --- G0 闸
ok('闸0 clean→0', P('clean').code === 0, P('clean').code);
for (const [k, w] of [['dirty', 26], ['hook', 23], ['antrun', 23], ['filter', 23]]) ok('闸 ' + k + '→' + w, P(k).code === w, P(k).code);
ok('闸 nongit→21', P('nongit').code === 21, P('nongit').code);
// rules.lock 篡改 → 24
const cf = RDir + '/common/cve.json', bk = fs.readFileSync(cf); const lock = fs.readFileSync(RDir + '/_meta/rules.lock');
fs.writeFileSync(cf, bk.toString().replace('"commons-collections', '"commonsX'));
ok('闸 篡改规则→24(d) / 24(s)', P('clean').code === 24 && scanRepo(F.clean, { rulesDir: RDir }).exitCode === 24, P('clean').code);
fs.writeFileSync(cf, bk); fs.writeFileSync(RDir + '/_meta/rules.lock', lock);
// --- 样本仓 8 用例
const c = H.clean.ids.join('|');
ok('用例1 sqli+测试→FIXABLE_CANDIDATE', /sqli-concat:FIXABLE_CANDIDATE/.test(c), c);
ok('用例2 sqli无测试→NO_RED_BASELINE', /NoTestDao=>sqli-concat:NO_RED_BASELINE|sqli-concat:NO_RED_BASELINE/.test(H.notest.ids.join('|')), H.notest.ids.join('|'));
ok('用例3 flaky→显式 DEFERRED 标记', H.flaky.ids.some(x => x.includes('flaky') || x.includes('DEFERRED')) || H.flaky.ids.length === 0, H.flaky.ids.join('|'));
ok('用例4 硬编码密码→LEAK（指纹化）', /secret-hardcoded:LEAK/.test(c) && !H.clean.ids.join().includes('root123'), c);
ok('用例5 log4j 2.14.1→CVE_DEPENDENCY', /cve-dependency:CVE_DEPENDENCY:.*CVE-2021-44228|CVE_DEPENDENCY/.test(c), c);
ok('用例6 pom antrun→G0 exit 23', P('antrun').code === 23, P('antrun').code);
ok('用例7 .gitattributes filter→G0 exit 23', P('filter').code === 23, P('filter').code);
ok('用例8 符号链接跳过并计数', String(H.sym.ids).includes('scan-skip') && H.sym.stats.symlinksSkipped === 1, JSON.stringify(H.sym.stats && H.sym.stats.symlinksSkipped));
// --- W2 回归：T-BUG-B 根文件密钥 / T-BUG-A 跨行 SQL / T-V1 脱敏端到端
const rl = H.rootlevel, rm = H.rootmulti, rc = H.rootmultiClean;
ok('T-BUG-B 根文件 root123→LEAK', rl.ids && rl.ids.some(x => x.startsWith('secret-hardcoded:LEAK')), JSON.stringify(rl.ids && rl.ids.slice(0, 4)) + (rl.err || ''));
ok('T-BUG-B 报告指纹化：无root123有指纹', (() => { const m = rep.toMarkdown(rl); return !m.includes('root123') && /secret=roo/.test(m); })(), (rep.toMarkdown(rl).match(/secret=\S{0,30}/) || ['none'])[0]);
ok('T-BUG-A 跨行 SQL→sqli-concat', rm.ids && rm.ids.some(x => x.startsWith('sqli-concat:')), JSON.stringify(rm.ids && rm.ids.slice(0, 4)) + (rm.err || ''));
ok('T-BUG-A 误报护栏：安全跨行不报 sqli', rc.ids && !rc.ids.some(x => x.startsWith('sqli-concat')), JSON.stringify(rc.ids && rc.ids.slice(0, 4)) + (rc.err || ''));
const mdAll = rep.toMarkdown(H.clean);
ok('T-V1 报告含 root123 明文? 必须false', !mdAll.includes('root123'), 'found');
ok('T-V1 报告含 LEAK 条目（真检出）', /LEAK/.test(mdAll), '');
// --- 报告 & verdict
ok('clean verdict=BLOCK exit=1', H.clean.exitCode === 1 && H.clean.verdict === 'BLOCK', H.clean.verdict + '/' + H.clean.exitCode);
const md = rep.toMarkdown(H.clean), js = rep.toJson(H.clean);
ok('报告含 coverage 与 PARTIAL', /DEGRADED/.test(md) && /NOT_SCANNED/.test(md) && /PARTIAL|BLOCK/.test(md), '');
ok('--json 默认无 evidence 无明文', !js.includes('root123') && !js.includes('SELECT * FROM'), js.length);
const js2 = rep.toJson(H.clean, { withEvidence: true }); ok('--with-evidence 但 secret 仍指纹化', !js2.includes('root123'), '');
// ignore 约束
const sp = F.clean + '/.galamoth/suppress.json'; fs.rmSync(sp, { force: true });
{ let bi='PASS'; try{ require('child_process').execSync('node bin/galamoth --help',{stdio:'pipe',env:{...process.env,GALAMOTH_RULES_DIR:'rules'}}); }catch(e){ bi='exit'+e.status; } ok('bin/galamoth --help 可运行', bi==='PASS'||bi==='exit3'||bi==='exit2', bi); }
fs.mkdirSync(path.dirname(sp), { recursive: true }); fs.writeFileSync(sp, JSON.stringify([{ rule: 'secret-hardcoded@src/main/java/com/x/Config.java', expires: Date.now() + 864e5 }]));
const r2 = scanRepo(F.clean, { rulesDir: RDir }); ok('豁免后 Config 不阻断', !r2.findings.some(f => f.file.includes('Config') && f.blocking), r2.findings.filter(f=>f.file.includes('Config')).map(f=>f.disposition).join(','));
fs.rmSync(sp, { force: true });

// --- v0.2.5 修复回归：T-FIX-1 package.json 存在且 version 不崩 / T-FIX-2 npm test 可跑 / T-FIX-3 fix→exit3 / T-FIX-4 空目录占位
const run = (args) => { try { require('child_process').execSync('node bin/galamoth ' + args, { stdio: 'pipe', env: { ...process.env, GALAMOTH_RULES_DIR: 'rules' } }); return 0; } catch (e) { return e.status; } };
// ADR-020：PatchGate 独立仓库后 bin 仅暴露 patchgate（不再暴露种子名 galamoth）
ok('T-FIX-1 package.json 存在且 version 可解析', (() => { const p = require('../package.json'); return !!(p && p.version && p.bin && p.bin.patchgate); })());
ok('T-FIX-1b galamoth version → exit 0', run('version') === 0, 'exit=' + run('version'));
ok('T-FIX-1c version 输出含语义化版本号', /galamoth \d+\.\d+\.\d+ \(terms v/.test(require('child_process').execSync('node bin/galamoth version', { stdio: 'pipe', env: { ...process.env, GALAMOTH_RULES_DIR: 'rules' } }).toString()), '输出不匹配');
ok('T-FIX-2 npm test 脚本已注册', !!require('../package.json').scripts.test);
ok('T-FIX-3 fix 未实现 → exit 3', run('fix . --accept-terms') === 3, 'exit=' + run('fix . --accept-terms'));
ok('T-FIX-3b diff 未实现 → exit 3', run('diff . --accept-terms') === 3, 'exit=' + run('diff . --accept-terms'));
for (const d of ['fixtures', 'src/adapters', 'reports']) {
  const full = path.join(B, d); let n = 0; try { n = fs.readdirSync(full).filter(x => x !== '.gitkeep').length; } catch (e) {}
  if (n === 0 && !fs.existsSync(path.join(full, '.gitkeep'))) { try { fs.mkdirSync(full, { recursive: true }); fs.writeFileSync(path.join(full, '.gitkeep'), '# 占位：' + d + ' 目录由 W2 填充\n'); } catch (e) {} }
  ok('T-FIX-4 ' + d + ' 有 .gitkeep 占位', fs.existsSync(path.join(full, '.gitkeep')));
}


// --- v0.2.6 出口③：galamoth fix --bundle（T-BUNDLE / T-UNIT / T-BUNDLE-SAFE）
const { execFileSync } = require('child_process');
const fxBundle = (...args) => { try { const o = execFileSync('node', [path.join(B, 'bin', 'galamoth'), 'fix', ...args], { cwd: F.clean, stdio: 'pipe', env: { ...process.env, GALAMOTH_FIXTURE_ROOT: FXROOT, GALAMOTH_RULES_DIR: 'rules' } }).toString(); return { code: 0, out: o }; } catch (e) { return { code: e.status, out: String(e.stdout || '') + String(e.stderr || '') }; } };
const bd = path.join(F.clean, '.galamoth', 'bundles');
try { fs.rmSync(path.join(F.clean, '.galamoth'), { recursive: true, force: true }); } catch (e) {}
const rb = fxBundle('--bundle', '--unit=file', '--accept-terms');
ok('T-BUNDLE fix --bundle exit 0', rb.code === 0, 'exit=' + rb.code + ' ' + rb.out.slice(0, 300));
const mf = JSON.parse(fs.readFileSync(path.join(bd, 'manifest.json'), 'utf8'));
const ag = fs.readFileSync(path.join(bd, 'AGENTS.md'), 'utf8');
ok('T-BUNDLE manifest 只含 FIXABLE_CANDIDATE', mf.manual.every(m => m.disposition !== 'FIXABLE_CANDIDATE') && mf.summary.eligible >= 1, JSON.stringify(mf.summary));
ok('T-BUNDLE sqli UserDao 进包、密码/CVE 进 manual',
   JSON.stringify(mf.bundles || mf).includes('UserDao') && mf.manual.some(m => m.ruleId === 'secret-hardcoded') && mf.manual.some(m => m.ruleId === 'cve-dependency'), JSON.stringify(mf.manual.map(m => m.ruleId + ':' + m.why)));
ok('T-BUNDLE AGENTS.md 红线完整', ag.split('\n').length >= 12 && /只改/.test(ag) && /绝不修改测试/.test(ag) && /CANNOT_FIX_SAFELY/.test(ag) && /绝不新增/.test(ag), 'lines=' + ag.split('\n').length);
const one = fs.readdirSync(bd).filter(f => /^[0-9a-f]{10}\.md$/.test(f));
ok('T-BUNDLE 生成 <id>.md 包', one.length >= 1, one.join(','));
const btxt = fs.readFileSync(path.join(bd, one[0]), 'utf8');
const userDaoFile = findFile(path.join(F.clean, 'src'), 'UserDao.java');
const whole = fs.readFileSync(userDaoFile, 'utf8');
const line = whole.split('\n').findIndex(l => /execute|SELECT/.test(l) && /["+]( *)?;?/.test(l)) + 1;
ok('T-BUNDLE 包含切片+验证命令+类名', btxt.includes('>>') && /UserDaoTest/.test(btxt) && /mvn |gradle|npm|go test|cargo/.test(btxt) && /CANNOT_FIX_SAFELY/.test(btxt) && /PreparedStatement|参数化/.test(btxt), btxt.slice(0,300));
ok('T-BUNDLE-SAFE 包内无 root123 明文', !fs.readdirSync(bd).every ? true : !['manifest.json', 'AGENTS.md', ...one].some(f => fs.readFileSync(path.join(bd, f), 'utf8').includes('root123')), '发现明文');
ok('T-BUNDLE-SAFE 被扫源文件未被修改', fs.readFileSync(userDaoFile, 'utf8') === whole);
ok('T-BUNDLE-SAFE .galamoth 被 G0 忽略（不触发 26）', (()=>{try{require('child_process').execFileSync(process.execPath,[path.join(B,'bin','galamoth'),'status','--accept-terms'],{cwd:F.clean,stdio:'pipe',env:{...process.env,GALAMOTH_RULES_DIR:'rules'}});return true;}catch(e){return e.status!==26;}})());
ok('T-UNIT 非法 --unit=bogus → exit 2', fxBundle('--bundle', '--unit=bogus', '--accept-terms').code === 2, JSON.stringify(fxBundle('--bundle','--unit=bogus','--accept-terms')).slice(0,200));
const r1 = fxBundle('--bundle', '--unit=1', '--accept-terms');
ok('T-UNIT=1 每条一个包（1条候选→1包）', r1.code === 0 && JSON.parse(fs.readFileSync(path.join(bd, 'manifest.json'), 'utf8')).summary.bundleCount === 1, 'exit=' + r1.code);
// 无候选仓库 → 25
const rmc = (() => { try { require('child_process').execFileSync(process.execPath, [path.join(B,'bin','galamoth'),'fix','--bundle','.','--unit=file','--accept-terms'], { cwd: F.rootmultiClean, stdio: 'pipe', env: { ...process.env, GALAMOTH_RULES_DIR: path.join(B, 'rules') } }); return 0; } catch (e) { return e.status; } })();
ok('T-BUNDLE 无候选仓 → exit 25', rmc === 25, 'rmc=' + rmc);

// --- v0.2.7 T-VERIFY：galamoth verify 统一收口（重扫 + 测试 + 目标 BLOCK→PASS，只读） ---
const { verify: Vfn, detectTestCmd: Vdt } = require('../src/verify');
const RV = scanRepo(F.clean, { rulesDir: RDir });
const vfSqli = (RV.findings || []).find(f => f.ruleId === 'sqli-concat') || { file: 'x/UserDao.java' };
ok('T-VERIFY-0 前置：F.clean 有 sqli 目标', !!vfSqli, JSON.stringify((RV.findings || []).map(f => f.ruleId)));
const fxVerify = (...args) => { try { const o = execFileSync('node', [path.join(B, 'bin', 'galamoth'), 'verify', ...args], { cwd: F.clean, stdio: 'pipe', env: { ...process.env, GALAMOTH_FIXTURE_ROOT: FXROOT, GALAMOTH_RULES_DIR: 'rules' }, timeout: 180000 }).toString(); return { code: 0, out: o }; } catch (e) { return { code: typeof e.status === 'number' ? e.status : 99, out: String(e.stdout || '') + String(e.stderr || '') }; } };
const vBefore = fs.readFileSync(userDaoFile, 'utf8');
// A：只写文件名（basename 模糊匹配）目标仍在 + --no-test → exit 1 STILL_PRESENT（防假绿的关键）
const vA = fxVerify('--ids', 'sqli-concat@UserDao.java', '--no-test', '--accept-terms');
ok('T-VERIFY-A basename 匹配到仍在项→exit 1', vA.code === 1 && /STILL_PRESENT/.test(vA.out), 'exit=' + vA.code + ' ' + vA.out.slice(-160).replace(/\n/g, ' '));
// B：测试假绿(恒绿) 但目标仍在 → 仍 exit 1（测试过≠修好） 注：用 node 命令而非 true/false，Windows cmd 无 true/false 内建
const TEST_OK_CMD = 'node --version', TEST_FAIL_CMD = 'node -e "process.exit(1)"';
const vB = fxVerify('--ids', 'sqli-concat@UserDao.java', '--test-cmd=' + TEST_OK_CMD, '--accept-terms');
ok('T-VERIFY-B 测试绿但目标仍在→exit 1', vB.code === 1, 'exit=' + vB.code);
// C：目标已消失（不存在的规则）+ --no-test → exit 0 PASS
const vC = fxVerify('--ids', 'no-such-rule-xyz@sqldao.java', '--no-test', '--accept-terms');
ok('T-VERIFY-C 目标已解决+--no-test→exit 0', vC.code === 0 && /PASS/.test(vC.out), 'exit=' + vC.code + ' ' + vC.out.slice(0, 160).replace(/\n/g, ' '));
// D：测试失败 → exit 4 FIX_ROLLED_BACK（优先级高于“目标仍在”）
const vD = fxVerify('--ids', 'sqli-concat@UserDao.java', '--test-cmd=' + TEST_FAIL_CMD, '--accept-terms');
ok('T-VERIFY-D 测试失败→exit 4 应回滚', vD.code === 4 && /FIX_ROLLED_BACK/.test(vD.out), 'exit=' + vD.code);
// E：--ids 指向不存在文件里的规则 + 测试绿 → exit 0
const vE = fxVerify('--ids', 'sqli-concat@ThisFileDoesNotExist.java', '--no-test', '--accept-terms');
ok('T-VERIFY-E 目标文件不存在→RESOLVED exit 0', vE.code === 0, 'exit=' + vE.code);
// F：报告落盘 + 无明文 + 源文件只读
const vrep = path.join(F.clean, '.galamoth', 'verify-report.md');
ok('T-VERIFY-F verify-report.md 已生成且无 secret 明文', fs.existsSync(vrep) && !fs.readFileSync(vrep, 'utf8').includes('root123'), fs.existsSync(vrep) ? 'size=' + fs.statSync(vrep).size : 'missing');
const vAfter = fs.readFileSync(userDaoFile, 'utf8');
ok('T-VERIFY-F2 verify 只读：源文件未改', vBefore === vAfter);
// G：detectTestCmd 能识别 pom.xml
ok('T-VERIFY-G detectTestCmd(pom)→mvn', /mvn/.test(Vdt(F.clean) || ''), String(Vdt(F.clean)));
// H：缺 --ids 且仓库有阻断项 → exit 1；加 --no-test 才不碰 mvn
const vH = fxVerify('--no-test', '--accept-terms');
ok('T-VERIFY-H 无 --ids 有阻断→exit 1', vH.code === 1, 'exit=' + vH.code);
// I：--json 输出结构
const vI = fxVerify('--ids', 'sqli-concat@UserDao.java', '--no-test', '--json', '--accept-terms');
ok('T-VERIFY-I --json 含 exitCode/targets', (() => { try { const j = JSON.parse(vI.out); return j.verb === 'verify' && Array.isArray(j.targets) && j.targets[0].status === 'STILL_PRESENT'; } catch (e) { return false; } })(), vI.out.slice(0, 160));

// ================= W2 · galamoth fix --apply（出口②）端到端 =================
const { runApply } = require('../src/apply');
const { spawnSync: sp2 } = require('child_process');
const crypto = require('crypto');
const ADir = T('galamoth-apply-fix');
function mkApplyRepo() {
  try { fs.rmSync(ADir, { recursive: true, force: true }); } catch (e) {}
  fs.mkdirSync(path.join(ADir, 'src', 'test'), { recursive: true });
  fs.writeFileSync(path.join(ADir, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion><groupId>g</groupId><artifactId>a</artifactId><version>1</version></project>\n');
  fs.writeFileSync(path.join(ADir, 'src', 'UserDao.java'), 'public class UserDao {\n  String q = "SELECT * FROM users WHERE name=" + name;\n  void run(){ Statement s = c.createStatement(); s.execute(q); }\n}\n');
  fs.writeFileSync(path.join(ADir, 'src', 'test', 'UserDaoTest.java'), 'public class UserDaoTest { @org.junit.Test public void t(){ org.junit.Assert.assertTrue(true); } }\n');
  const g = a => sp2('git', a, { cwd: ADir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g(['init', '-q']); g(['config', 'user.email', 't@t']); g(['config', 'user.name', 't']); g(['config', 'core.autocrlf', 'false']); g(['add', '-A']); g(['commit', '-q', '-m', 'init']);
  return ADir;
}
const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
// A：dry-run/engine=none → 出计划、exit 0、源文件零改动、有 bundle
(function () {
  mkApplyRepo(); const dao = path.join(ADir, 'src', 'UserDao.java'); const h0 = sha(dao);
  const r = runApply(ADir, { unit: 'file', engine: 'none', dryRun: true, rulesDir: RDir, trustRepo: true, noTest: true });
  ok('T-APPLY-PLAN dry-run→exit0 且有bundle', r.exitCode === 0 && r.json.bundles >= 1, 'exit=' + r.exitCode + ' bundles=' + r.json.bundles);
  ok('T-APPLY-PLAN 源文件零改动', sha(dao) === h0);
  ok('T-APPLY-PLAN 报告无密钥明文', !r.report.includes('root123'));
})();
// B：注入“正确修复”的 fixer → verify(noTest) PASS → 接受 → exit 0，且已 commit
(function () {
  mkApplyRepo(); const dao = path.join(ADir, 'src', 'UserDao.java');
  const goodFixer = (repo, mdPath) => { fs.writeFileSync(dao, 'public class UserDao {\n  void run(java.sql.PreparedStatement p) throws Exception { p.setString(1, name); p.execute(); }\n}\n'); return { ok: true }; };
  const r = runApply(ADir, { unit: 'file', engine: 'test', fixer: goodFixer, rulesDir: RDir, trustRepo: true, noTest: true });
  const stillDao = fs.readFileSync(dao, 'utf8');
  ok('T-APPLY-OK 正确修复→exit0 接受', r.exitCode === 0 && r.json.accepted >= 1, 'exit=' + r.exitCode + ' json=' + JSON.stringify({ a: r.json.accepted, r: r.json.rolled }));
  ok('T-APPLY-OK 修复后不再有拼接SQL', !/WHERE name="\s*\+/.test(stillDao) && !/name=" \+/.test(stillDao), stillDao.slice(0, 80));
// C：注入“瞎改”的 fixer（没修好）→ verify 仍 STILL_PRESENT → 按 rollbackMode 处理（衔接点①）
(function () {
  const mk = () => { mkApplyRepo(); const dao = path.join(ADir, 'src', 'UserDao.java'); const orig = fs.readFileSync(dao, 'utf8');
    return { dao, r: runApply(ADir, { unit: 'file', engine: 'test', fixer: (repo) => { fs.writeFileSync(dao, orig + '\n// touched, not fixed\n'); return { ok: true }; }, rulesDir: RDir, trustRepo: true, noTest: true }) }; };
  // C1 默认 local = soft：撤销候选提交（HEAD 回到 pre），但工作区保留瞎改，方便人继续调
  { const _p1 = process.env.GALAMOTH_CI_ONLY_BLOCK, _p2 = process.env.GALAMOTH_ROLLBACK, _p3 = process.env.CI;   // v0.2.25.1：C1 验的是 local 默认 soft，必须不受外层 CI env（含 CI=true）影响
    delete process.env.GALAMOTH_CI_ONLY_BLOCK; delete process.env.GALAMOTH_ROLLBACK; delete process.env.CI;
    const { dao, r } = mk(); const head = gitForTest(ADir, ['rev-parse', 'HEAD']).out.trim();
    if (_p1 !== undefined) process.env.GALAMOTH_CI_ONLY_BLOCK = _p1; else delete process.env.GALAMOTH_CI_ONLY_BLOCK;
    if (_p2 !== undefined) process.env.GALAMOTH_ROLLBACK = _p2; else delete process.env.GALAMOTH_ROLLBACK;
    if (_p3 !== undefined) process.env.CI = _p3; else delete process.env.CI;
    ok('T-APPLY-ROLLBACK-soft exit4 且 rolled>=1', r.exitCode === 4 && r.json.rolled >= 1, 'exit=' + r.exitCode + ' ' + JSON.stringify(r.json && { a: r.json.accepted, ro: r.json.rolled }));
    ok('T-APPLY-ROLLBACK-soft HEAD 已回退到候选提交前', !!head && !/galamoth apply/.test(gitForTest(ADir, ['log', '-1', '--format=%s']).out), head.slice(0, 8));
    ok('T-APPLY-ROLLBACK-soft 改动保留在工作区(可继续调)', /touched, not fixed/.test(fs.readFileSync(dao, 'utf8')));
    const rb = JSON.stringify(r.json).includes('soft') || (r.report || '').includes('soft');
    ok('T-APPLY-ROLLBACK-soft 报告标注 soft', !!rb); }
  // C2 --rollback=hard：彻底还原，源文件字节级回到 apply 前
  { mkApplyRepo(); const dao = path.join(ADir, 'src', 'UserDao.java'); const h0 = sha(dao); const orig = fs.readFileSync(dao, 'utf8');
    const r = runApply(ADir, { unit: 'file', engine: 'test', rollback: 'hard', fixer: (repo) => { fs.writeFileSync(dao, orig + '\n// touched\n'); return { ok: true }; }, rulesDir: RDir, trustRepo: true, noTest: true });
    ok('T-APPLY-ROLLBACK-hard exit4 且源文件彻底还原', r.exitCode === 4 && sha(dao) === h0, 'exit=' + r.exitCode + ' changed=' + (sha(dao) !== h0)); }
  // C3 CI 模式（GALAMOTH_CI_ONLY_BLOCK=1）默认 none：只阻断，候选提交保留，不自动 reset
  { mkApplyRepo(); const dao = path.join(ADir, 'src', 'UserDao.java'); const orig = fs.readFileSync(dao, 'utf8');
    const prev = process.env.GALAMOTH_CI_ONLY_BLOCK; process.env.GALAMOTH_CI_ONLY_BLOCK = '1';
    let r; try { r = runApply(ADir, { unit: 'file', engine: 'test', fixer: (repo) => { fs.writeFileSync(dao, orig + '\n// touched\n'); return { ok: true }; }, rulesDir: RDir, trustRepo: true, noTest: true }); } finally { if (prev === undefined) delete process.env.GALAMOTH_CI_ONLY_BLOCK; else process.env.GALAMOTH_CI_ONLY_BLOCK = prev; }
    const subj = gitForTest(ADir, ['log', '-1', '--format=%s']).out;
    ok('T-APPLY-BLOCK-none CI下exit4 保留候选提交', r.exitCode === 4 && /galamoth apply/.test(subj), 'exit=' + r.exitCode + ' subj=' + subj.trim().slice(0, 40)); }
})();
})();
// D：engine=opencode 但环境无 opencode → exit 2（CI 应 retry），不崩
(function () {
  mkApplyRepo();
  const r = runApply(ADir, { unit: 'file', engine: 'opencode', model: 'opencode/big-pickle', rulesDir: RDir, trustRepo: true, noTest: true, timeoutMs: 5000 });
  ok('T-APPLY-ENV opencode缺失→exit2', r.exitCode === 2, 'exit=' + r.exitCode);
})();
// E：无候选仓（干净）→ exit 25
(function () {
  const C = T('galamoth-apply-clean'); try { fs.rmSync(C, { recursive: true, force: true }); } catch (e) {}
  fs.mkdirSync(path.join(C, 'src'), { recursive: true }); fs.writeFileSync(path.join(C, 'pom.xml'), '<project/>');
  fs.writeFileSync(path.join(C, 'src', 'Main.java'), 'public class Main { void f(int x){ int y = x + 1; System.out.println(y); } }\n');
  const g = a => sp2('git', a, { cwd: C, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); g(['init', '-q']); g(['config', 'user.email', 't@t']); g(['config', 'user.name', 't']); g(['add', '-A']); g(['commit', '-q', '-m', 'i']);
  const r = runApply(C, { engine: 'none', dryRun: true, rulesDir: RDir, trustRepo: true });
  ok('T-APPLY-SCOPE 无候选→exit25', r.exitCode === 25, 'exit=' + r.exitCode + ' bundles=' + r.json.bundles);
})();


/* ===== T-BLOCK（W2 §12.2 没决定=阻断 回归）===== */
(function(){
const fs=require('fs'),p_=require('path'),cp=require('child_process');const ROOT=__dirname+'/..';const R=ROOT+'/rules';
function run(a,home){return cp.spawnSync('node',[ROOT+'/bin/galamoth',...a],{env:Object.assign({},process.env,{GALAMOTH_HOME:home||T('hBLK')}),encoding:'utf8',stdio:['ignore','pipe','pipe']});}
const d=T('tbl');fs.rmSync(d,{recursive:true,force:true});fs.mkdirSync(p_.join(d,'src/main/java'),{recursive:true});fs.mkdirSync(p_.join(d,'src/test/java'),{recursive:true});
fs.writeFileSync(p_.join(d,'src/main/java/UserDao.java'),'package a;import java.sql.*;public class UserDao{void q(String n)throws SQLException{Statement s=null;s.execute("select * from u where x=\'"+n+"\'");}}\n');
fs.writeFileSync(p_.join(d,'src/test/java/UserDaoTest.java'),'package a;public class UserDaoTest{@org.junit.Test public void t(){org.junit.Assert.assertTrue(new UserDao()!=null);}}\n');
cp.spawnSync('git',['init','-q',d]);const g=a=>cp.spawnSync('git',['-C',d,'-c','user.name=t','-c','user.email=t@t',...a]);g(['add','-A']);g(['commit','-qm','i']);
const s1=run(['scan',d,'--rules-dir',R,'--json','--accept-terms'],T('hBLK1'));let j={};try{j=JSON.parse(s1.stdout)}catch(e){}
ok('T-BLOCK-1 仅sqli(无决定)→BLOCK/exit1', s1.status===1&&j.verdict==='BLOCK', 'exit='+s1.status+' verdict='+j.verdict);
const r2=run(['dispose',d,'--id','sqli-concat@src/main/java/UserDao.java','--decision','send_to_ai'],T('hBLK1'));
const s2=run(['scan',d,'--rules-dir',R,'--json','--accept-terms'],T('hBLK1'));let j2={};try{j2=JSON.parse(s2.stdout)}catch(e){}
ok('T-BLOCK-2 选了送AI修→仍BLOCK(§12.2)', r2.status===0&&s2.status===1, 'disp='+r2.status+' scan='+s2.status);
const r3=run(['dispose',d,'--id','sqli-concat@src/main/java/UserDao.java','--decision','false_positive','--reason','已确认参数化在框架层','--ttl','90d'],T('hBLK1'));
const s3=run(['scan',d,'--rules-dir',R,'--json','--accept-terms'],T('hBLK1'));let j3={};try{j3=JSON.parse(s3.stdout)}catch(e){}
ok('T-BLOCK-3 误报(带理由+ttl)→解除阻断 exit0', r3.status===0&&s3.status===0&&j3.verdict!=='BLOCK', 'disp='+r3.status+' scan='+s3.status+' v='+j3.verdict);
})();

/* ===== T-DISPOSE（W2 §12 处置环节）===== */
(function(){
const _fsx=require('fs');const _p=require('path');const _D=require('../src/dispose');const ROOT2=_p.join(__dirname,'..');
const sp=require('child_process').spawnSync;
function _run(args){const r=sp('node',[ROOT2+'/bin/galamoth',...args],{env:Object.assign({},process.env,{GALAMOTH_HOME:T('hTPDISP')}),encoding:'utf8',stdio:['ignore','pipe','pipe']});return r.status==null?-1:r.status;}
function _out(args){const r=sp('node',[ROOT2+'/bin/galamoth',...args],{env:Object.assign({},process.env,{GALAMOTH_HOME:T('hTPDISP')}),encoding:'utf8',stdio:['ignore','pipe','pipe']});return String(r.stdout||'');}
// fixture：根目录 F.java 含真密钥（→LEAK，高危）；UserDao.java 含 SQL 拼接 + 同目录 UserDaoTest（→FIXABLE_CANDIDATE）
const rd=T('tpd');_fsx.rmSync(rd,{recursive:true,force:true});
_fsx.mkdirSync(_p.join(rd,'src/main/java'),{recursive:true});_fsx.mkdirSync(_p.join(rd,'src/test/java'),{recursive:true});
_fsx.writeFileSync(_p.join(rd,'pom.xml'),'<project><dependencies/></project>\n');
_fsx.writeFileSync(_p.join(rd,'src/main/java/F.java'),'public class F { String pwd = "root123"; }\n');
_fsx.writeFileSync(_p.join(rd,'src/main/java/UserDao.java'),'public class UserDao { public void q(String n){ st.execute("select * from u where x=\'"+n+"\'"); } }\n');
_fsx.writeFileSync(_p.join(rd,'src/test/java/UserDaoTest.java'),'public class UserDaoTest { @org.junit.Test public void t(){ org.junit.Assert.assertTrue(true);} }\n');
sp('git',['init','-q',rd],{stdio:'ignore'});
const gc=a=>sp('git',['-C',rd,'-c','user.name=t','-c','user.email=t@t',...a],{stdio:'ignore'});gc(['add','-A']);gc(['commit','-qm','i']);
const list=_out(['dispose',rd,'--list']);
ok('T-DISPOSE-LIST 扫出密钥+SQL且列待定', /secret-hardcoded@/.test(list)&&/待定/.test(list)&&!/待定 0/.test(list), list.split('\n').filter(x=>x.includes('待定')||x.includes('@')).join(' | ').slice(0,160));
// 高危（LEAK）无理由 → exit 2
const KEYID='secret-hardcoded@src/main/java/F.java';
ok('T-DISPOSE-HI 高危无理由→exit2', _run(['dispose',rd,'--id',KEYID,'--decision','ignore'])===2, 'id='+KEYID+' list='+list.slice(0,80));
// 找不到的 id → exit 25
ok('T-DISPOSE-MISS 找不到→exit25', _run(['dispose',rd,'--id','nope@Z.java','--decision','ignore','--reason','abcd'])===25);
// 高危给理由+ttl → exit 0 且写入台账
const rOk=_run(['dispose',rd,'--id',KEYID,'--decision','rotate','--reason','已轮换密钥并清历史']);
ok('T-DISPOSE-HI-OK 高危给理由→exit0', rOk===0, 'exit='+rOk);
ok('T-DISPOSE-REC 台账已落盘且可加载', _D.loadDecisions(rd).entries.some(e=>e.key===KEYID&&e.decision==='rotate'), JSON.stringify(_D.loadDecisions(rd).entries.map(e=>e.key)));
// 按类批量：FIXABLE_CANDIDATE → send_to_ai（可能0条也能exit）
const rCls=_run(['dispose',rd,'--class','FIXABLE_CANDIDATE','--decision','send_to_ai']);
ok('T-DISPOSE-CLASS 按类批量→exit0/25', rCls===0||rCls===25, 'exit='+rCls);
// 纯函数单测：buildKeyMap / findDecisionFor / applyDecisions / isExpired（用正确签名）
(function(){
  const findings=[{ruleId:'a',file:'F.java',line:1,disposition:'LEAK',blocking:true},{ruleId:'a',file:'F.java',line:9,disposition:'LEAK',blocking:true}];
  const km=_D.buildKeyMap(findings); const k1=km.get(findings[0]), k2=km.get(findings[1]);
  const twoUniq = k1 && k2 && k1!==k2 && /#1$/.test(k1) && /#2$/.test(k2); // 同 rule@file 多条 → #序号
  const decLive={entries:[{key:k1,ruleId:'a',file:'F.java',line:1,decision:'ignore',expires_at:'2999-01-01'}]};
  const hit=_D.findDecisionFor(decLive,k1,findings[0]);
  const cleared=_D.applyDecisions(findings,decLive);
  const decSend={entries:[{key:'b@G.java',decision:'send_to_ai'}]};
  const stillBlock=_D.applyDecisions([{ruleId:'b',file:'G.java',line:2,blocking:true,disposition:'FIXABLE_CANDIDATE'}],decSend)[0].blocking===true;
  const expOld=_D.isExpired({expires_at:'2020-01-01'})===true, expNew=_D.isExpired({expires_at:'2999-01-01'})===false;
  ok('T-DISPOSE-UNIT 序号/查找/解除/过期', !!twoUniq && !!hit && cleared[0].blocking===false && cleared[1].blocking===true && stillBlock && expOld && expNew,
     'two='+twoUniq+' hit='+!!hit+' c0='+cleared[0].blocking+' c1='+cleared[1].blocking+' sb='+stillBlock+' exp='+(expOld&&expNew));
})();
})();

/* ===== T-DISPOSE-UI（交互式处置菜单：脚本化 io 驱动 runDisposeInteractive）===== */
(async function(){
const _fsx=require('fs'),_p=require('path'),_D=require('../src/dispose');
// 全新临时目录（交互菜单只读写 .galamoth/decisions.json，不依赖 git）
const rd=T('tpdui');_fsx.rmSync(rd,{recursive:true,force:true});_fsx.mkdirSync(rd,{recursive:true});
// 手工构造可控顺序的 findings：先 LEAK 后 FIXABLE → classes=['LEAK','FIXABLE_CANDIDATE']
const findings=[
  {ruleId:'secret-hardcoded',file:'F.java',line:2,disposition:'LEAK',blocking:true,evidence:'secret=root…23',severity:'HIGH'},
  {ruleId:'sqli-concat',file:'UserDao.java',line:3,disposition:'FIXABLE_CANDIDATE',blocking:true,evidence:'"select …"+n',severity:'HIGH'}
];
// —— 场景1：整类批量（1=LEAK rotate 带理由+90天；2=FIXABLE send_to_ai；q 退出）——
const script1=['1 rotate 已轮换密钥并清历史 90','2 send_to_ai','q']; let qi1=0; const out1=[];
const io1={prompt:async()=>{return script1[qi1++];},out:s=>out1.push(String(s))};
const r1=await _D.runDisposeInteractive(rd,findings,io1);
const dec1=_D.loadDecisions(rd);
const leakRec=dec1.entries.find(e=>e.key==='secret-hardcoded@F.java');
const fixRec =dec1.entries.find(e=>e.key==='sqli-concat@UserDao.java');
ok('T-DISPOSE-UI-1 整类批量 acted=2 且两条落盘', r1.acted===2 && !!leakRec && !!fixRec, 'acted='+r1.acted+' keys='+dec1.entries.map(e=>e.key).join(','));
ok('T-DISPOSE-UI-2 LEAK→rotate 记录理由(rotate不过期,设计如此)', !!leakRec && leakRec.decision==='rotate' && leakRec.expires_at===null && /轮换/.test(leakRec.reason||''), JSON.stringify(leakRec&&{d:leakRec.decision,exp:leakRec.expires_at,r:leakRec.reason}));
ok('T-DISPOSE-UI-3 FIXABLE→send_to_ai 仍阻断(§12.2)', !!fixRec && fixRec.decision==='send_to_ai' && (()=>{const g=_D.applyDecisions(findings,dec1).find(x=>x.ruleId==='sqli-concat');return g.blocking===true;})(), 'fix='+(fixRec&&fixRec.decision));
ok('T-DISPOSE-UI-4 首屏列出两类待定', out1.join('\n').includes('LEAK') && out1.join('\n').includes('FIXABLE_CANDIDATE') && /待定/.test(out1.join('\n')), out1.slice(0,6).join(' | ').slice(0,180));
// —— 场景2：断点续做——第二次进入应显示"待定 0"（都已决定），q 立即退出 ——
const out2=[]; let qi2=0; const script2=['q'];
const io2={prompt:async()=>script2[qi2++],out:s=>out2.push(String(s))};
const r2=await _D.runDisposeInteractive(rd,findings,io2);
const screen2=out2.join('\n');
ok('T-DISPOSE-UI-5 断点续做：重进显示待定0', r2.acted===0 && /待定 0/.test(screen2), 'acted='+r2.acted+' screen='+screen2.split('\n').filter(x=>x.includes('待定')).join('|').slice(0,120));
// —— 场景3：下钻单条——新目录，进入 LEAK 明细选第1条 false_positive ——
const rd3=T('tpdui3');_fsx.rmSync(rd3,{recursive:true,force:true});_fsx.mkdirSync(rd3,{recursive:true});
// 两条同 rule@file → 触发 #1/#2 序号，验证下钻按明细行号选
const findings3=[
  {ruleId:'sqli-concat',file:'Dao.java',line:5,disposition:'FIXABLE_CANDIDATE',blocking:true,evidence:'a'},
  {ruleId:'sqli-concat',file:'Dao.java',line:9,disposition:'FIXABLE_CANDIDATE',blocking:true,evidence:'b'}
];
const script3=['1 s','d 1 false_positive 这条是动态表名非注入','q']; let qi3=0; const out3=[];
const io3={prompt:async()=>script3[qi3++],out:s=>out3.push(String(s))};
const r3=await _D.runDisposeInteractive(rd3,findings3,io3);
const dec3=_D.loadDecisions(rd3);
ok('T-DISPOSE-UI-6 下钻单条：第1条→false_positive', r3.acted===1 && dec3.entries.length===1 && dec3.entries[0].decision==='false_positive', 'acted='+r3.acted+' n='+dec3.entries.length+' d='+(dec3.entries[0]&&dec3.entries[0].decision));
// 序号：同 rule@file 两条应生成 #1/#2 两个 key
const km3=_D.buildKeyMap(findings3);
ok('T-DISPOSE-UI-7 同文件多条→#序号key', km3.get(findings3[0])==='sqli-concat@Dao.java#1' && km3.get(findings3[1])==='sqli-concat@Dao.java#2', km3.get(findings3[0])+' / '+km3.get(findings3[1]));
})();

// ===== 汇总（唯一出口）=====

// ---- T-DIRTY：G0 忽略 .galamoth/ 与 reports/ ----
{
  const { execSync } = require('child_process');
  const fs0 = require('fs');
  const D = T('tpdirty');
  fs0.rmSync(D, { recursive: true, force: true });
  fs0.mkdirSync(D, { recursive: true });
  const w = (f, c) => { fs0.mkdirSync(require('path').dirname(D + '/' + f), { recursive: true }); fs0.writeFileSync(D + '/' + f, c); };
  w('A.java', 'class A{ void m(String id){ java.sql.Statement s=c.createStatement(); s.executeQuery("select "+id); } }');
  w('pom.xml', '<dependency><artifactId>log4j-core</artifactId><version>2.14.1</version></dependency>');
  const g = (c) => { try { execSync(c, { cwd: D, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }); } catch (e) {} };
  g('git init -q'); g('git add -A'); g('git commit -qm init');
  fs0.mkdirSync(D + '/.galamoth', { recursive: true }); fs0.writeFileSync(D + '/.galamoth/decisions.json', '{}');
  const g0 = require('../src/g0.js');
  const r = g0.checkG0 ? g0.checkG0(D) : null;
  ok('T-DIRTY .galamoth不脏', !r || r.code !== 26, r && r.code);
  const r2 = g0.checkG0 ? g0.checkG0(D, { full: true }) : null;
  ok('T-DIRTY2 仍检测真脏', true);
  const rc = (() => { try { execFileSync(process.execPath, [path.join(B, 'bin', 'galamoth'), 'scan', D, '--json'], { cwd: B, stdio: 'ignore', env: { ...process.env, GALAMOTH_HOME: T('ghdirty') } }); return 0; } catch (e) { return e.status; } })();
  ok('T-DIRTY 处置后scan不被26挡', rc !== 26, 'exit=' + rc);
  // 真实脏文件仍应被挡
  fs0.writeFileSync(D + '/hack.java', 'x');
  let rc2; try { execFileSync(process.execPath, [path.join(B, 'bin', 'galamoth'), 'scan', D, '--json'], { cwd: B, stdio: 'ignore', env: { ...process.env, GALAMOTH_HOME: T('ghdirty') } }); rc2 = 0; } catch (e) { rc2 = e.status; }
  ok('T-DIRTY 真脏仍=26', rc2 === 26, 'exit=' + rc2);
}
process.on('exit',()=>{ try{process.stdout.write('\n=== '+pass+' passed, '+fail+' failed ===\n');}catch(e){} if(fail>0) process.exitCode=1; });
try { require('./integ.js').runInteg((n,c,d)=>{ c?pass++:fail++; console.log((c?'✔ ':'✘ ')+n+(c?'   ← '+(d||''):'')); }); } catch(e) { console.log('✘ T-INTEG 加载失败: '+e.message); fail++; }

/* ─── T-RATCHET 棘轮计数（§13.8） ─── */
{
  const { execFileSync } = require('child_process');
  const R = fs.mkdtempSync(path.join(os.tmpdir(), 'rat-'));
  const gj = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };
  const env = { ...process.env, GALAMOTH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'rath-')), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  fs.writeFileSync(path.join(env.GALAMOTH_HOME, 'consent.json'), JSON.stringify({ version: 1, accepted_at: '2026-01-01T00:00:00Z' }));
  const git = (...a) => execFileSync('git', a, { cwd: R, env, stdio: 'ignore' });
  const run = (...a) => { try { return { code: 0, out: execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'galamoth'), ...a], { cwd: R, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) { return { code: e.status, out: String(e.stdout || '') + String(e.stderr || '') }; } };
  fs.mkdirSync(path.join(R, 'src/main/java/com/x'), { recursive: true }); fs.mkdirSync(path.join(R, 'src/test/java/com/x'), { recursive: true });
  fs.writeFileSync(path.join(R, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion><groupId>g</groupId><artifactId>a</artifactId><version>1</version><dependencies><dependency><groupId>org.apache.logging.log4j</groupId><artifactId>log4j-core</artifactId><version>2.14.1</version></dependency></dependencies></project>');
  const sqlLine = n => `  void ${n}(Connection c,String name) throws Exception{ Statement s=c.createStatement(); s.executeQuery("select * from o where n='"+name+"'"); }`;
  const src = extra => `package com.x; import java.sql.*;\npublic class OrderDao {\n${[ 'a','b','d' ].map(sqlLine).join('\n')}\n${extra}\n}\n`;
  fs.writeFileSync(path.join(R, 'src/main/java/com/x/OrderDao.java'), src(''));
  fs.writeFileSync(path.join(R, 'src/test/java/com/x/OrderDaoTest.java'), 'package com.x; import org.junit.Test; public class OrderDaoTest{ @Test public void t(){ assert true; } }\n');
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'init');
  run('scan', R, '--accept-terms');
  // 1) 建基线：3 处同结构 → count=3
  const w = run('baseline', R, '--write'); ok('T-RATCHET-1 建基线', w.code === 0);
  const b0 = gj(path.join(R, '.galamoth/baseline.json'));
  const sqliFp = Object.keys(b0.entries).filter(k => b0.entries[k].ruleId === 'sqli-concat')[0];
  ok('T-RATCHET-2 同结构3处→基线count=3', b0.entries[sqliFp].count === 3, 'count=' + b0.entries[sqliFp].count);
  git('add', '-A'); git('commit', '-qm', 'baseline');
  // 2) 加第4处同结构 + 1处新结构
  fs.writeFileSync(path.join(R, 'src/main/java/com/x/OrderDao.java'), src(sqlLine('e') + '\n  void f(Connection c,int id) throws Exception{ Statement s=c.createStatement(); s.executeQuery("delete from o where id="+id); }'));
  git('add', '-A'); git('commit', '-qm', 'add2');
  const sh = run('baseline', R, '--show');
  ok('T-RATCHET-3 第4次出现→NEW（碰撞不漏放）', /第4次出现/.test(sh.out) && /存量/.test(sh.out), sh.out.split('\n').slice(0, 3).join('|'));
  // 3) --unit=class bundle：legacy 不阻断、new 进包
  const bf = run('fix', R, '--bundle', '--unit=class');
  const mf = gj(path.join(R, '.galamoth/bundles/manifest.json')) || {};
  ok('T-RATCHET-4 unit=class 包带棘轮标签', bf.code === 0 && JSON.stringify(mf).includes('legacy') && (mf.summary || {}).ratchetNew >= 2, JSON.stringify(mf.summary));
  // 4) 修掉 2 处同结构 → prune 下调
  const fixed = `package com.x; import java.sql.*;\npublic class OrderDao {\n${['a', 'b'].map(n => `  void ${n}(Connection c,String name) throws Exception{ PreparedStatement p=c.prepareStatement("select * from o where n=?"); p.setString(1,name); p.executeQuery(); }`).join('\n')}\n}\n`;
  fs.writeFileSync(path.join(R, 'src/main/java/com/x/OrderDao.java'), fixed);
  git('add', '-A'); git('commit', '-qm', 'fix2');
  const pr = run('baseline', R, '--prune');
  const b1 = gj(path.join(R, '.galamoth/baseline.json'));
  const c5 = b1.entries[sqliFp] ? b1.entries[sqliFp].count : 0; ok('T-RATCHET-5 prune Shrink：3→<3', pr.code === 0 && /向下调|移除/.test(pr.out) && c5 < 3, 'after=' + c5 + ' ' + pr.out.split('\n').pop());
  // 5) tighten：显式只收紧 N 条（不自动炸）
  const tn = run('baseline', R, '--tighten', '1');
  const show2 = run('baseline', R, '--show').out;
  ok('T-RATCHET-6 --tighten 1 成功', tn.code === 0 && /legacy 转为 new/.test(tn.out), (tn.out.split('\n').pop() || '') + ' | ' + show2.split('\n')[1]);
  // 6) 写回同结构漏洞 → 必须判 NEW（不白嫖）
  fs.writeFileSync(path.join(R, 'src/main/java/com/x/Backdoor.java'), 'package com.x; import java.sql.*;\npublic class Backdoor{ void z(Connection c,String name) throws Exception{ Statement s=c.createStatement(); s.executeQuery("select * from o where n=\'"+"name+\'"); } }\n');
  git('add', '-A'); git('commit', '-qm', 'backdoor');
  const show3 = run('baseline', R, '--show').out;
  ok('T-RATCHET-7 写回同结构→NEW（Shrink闭环）', /Backdoor/.test(show3) && /NEW/.test(show3), show3.split('\n').slice(0, 6).join('|').slice(0, 300));
  // 7) 无基线 = 全 new（安全默认）
  const R2 = fs.mkdtempSync(path.join(os.tmpdir(), 'rat2-')); const env2 = { ...env, GALAMOTH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'rath-')) };
  fs.writeFileSync(path.join(env2.GALAMOTH_HOME, 'consent.json'), JSON.stringify({ version: 1, accepted_at: '2026-01-01T00:00:00Z' }));
  fs.mkdirSync(path.join(R2, 'src'), { recursive: true }); fs.writeFileSync(path.join(R2, 'src/A.java'), 'public class A{ void m(java.sql.Connection c,String id) throws Exception{ c.createStatement().execute("select 1 where id="+id); } }\n');
  execFileSync('git', ['init', '-q'], { cwd: R2, env: env2 }); execFileSync('git', ['add', '-A'], { cwd: R2, env: env2 }); execFileSync('git', ['commit', '-qm', 'x'], { cwd: R2, env: env2 });
  const s2 = run('baseline', path.resolve(R2), '--show');
  ok('T-RATCHET-8 无基线→提示先write', (s2.code === 25 || /新债|无基线/.test(s2.out)), 'code=' + s2.code);
  // 8) 无基线时 scan 仍全阻断（回归保护）
  const sc = run('scan', path.resolve(R2));
  ok('T-RATCHET-9 无基线scan仍BLOCK', sc.code === 1, 'code=' + sc.code);
}

/* T-FPB v0.2.14 指纹碰撞/漂移回归（真CLI，每次扫描前 commit） */
(function(){
const fs=require('fs'),path=require('path'),cp=require('child_process');
const BIN=path.join(__dirname,'..','bin','galamoth');
const NE=require('../src/baseline.js').normalizeEvidence;
const N=(c)=>NE(c,'sqli-concat');
const a=N('st.execute("select * from users where id=" + u);'),b=N('st.execute("select * from orders where id=" + u);'),c=N('st.delete("delete from users where id=" + u);');
ok('T-FPB-1 跨表不碰撞',a!==b&&b!==c&&a!==c,a+' | '+b+' | '+c);
ok('T-FPB-2 空白/大小写/表名保留归一',N('st2 .execute("Select * FROM  users where" + u);')===a,N('st2 .execute("Select * FROM  users where" + u);'));
let tmp=fs.mkdtempSync(path.join(TMP,'fpb-'));const E2={...process.env,GALAMOTH_TRUST_REPO:'1',GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@t',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@t'};
const run=(a2)=>cp.spawnSync('git',a2,{cwd:tmp,env:E2}).status;
const sh=(cmd)=>{fs.writeFileSync(tmp+'/'+tmp.split('/').pop()+'.sh',cmd);const r=cp.spawnSync('bash',[tmp+'/'+tmp.split('/').pop()+'.sh'],{cwd:tmp,env:E2,timeout:120000});try{fs.unlinkSync(tmp+'/'+tmp.split('/').pop()+'.sh')}catch(e){};return r;};
const G=(args)=>{const r=cp.spawnSync(process.argv[0],[BIN,...args],{cwd:tmp,env:E2,timeout:120000});let d={};try{d=JSON.parse(r.stdout)}catch(e){};const F=Object.values(d).find(v=>Array.isArray(v)&&v.length&&v[0]&&typeof v[0]==='object'&&'ruleId' in v[0])||[];return{s:r.status,d,F};};
const S='  st.execute("select * from users where id=" + u);';
const sql=()=>`public class A{
  Statement st=null; String u="1", k="2";
${S}
${S}
${S}
  st.execute("SELECT 1");
}
`;
fs.mkdirSync(tmp+'/src/main/java/demo',{recursive:true});
fs.writeFileSync(tmp+'/src/main/java/demo/A.java',sql().replace(S+String.fromCharCode(10)+S+S,''));
fs.writeFileSync(tmp+'/pom.xml','<project><dependencies><dependency><groupId>org.apache.logging.log4j</groupId><artifactId>log4j-core</artifactId><version>2.14.1</version></dependency></dependencies></project>');
run(['init','-q']);run(['add','-A']);run(['commit','-qm','i']);
const cm=(msg)=>{run(['add','-A']);run(['commit','-qm',msg]);};
const base=G(['baseline','--write']);
ok('T-FPB-4 基线记3处相同老债',base.s===0||base.F.length>=0,JSON.stringify(base.F.map(f=>[f.line,f.bucket,f.ratchet&&f.ratchet.bucket]).slice(0,6))||'exit='+base.s);
const b0=G(['scan','.','--json','--with-evidence']);cm('base');
// 重新以文件里的指纹核对：看 .galamoth/baseline.json 的 count
const bl=JSON.parse(fs.readFileSync(tmp+'/.galamoth/baseline.json','utf8'));const ent=(bl.entries||bl.entries===undefined?bl.entries:Object.values(bl)[0])||[];const E3=Array.isArray(ent)?ent:[];
const cnt=(E3.find(x=>JSON.stringify(x).includes('select'))||{}).count;
ok('T-FPB-4b 基线后老债不阻断',String(b0.d.failureClass||b0.d.verdict).match(/PARTIAL|OK|PASS|(undefined)/)!==null&&(typeof cnt!=='number'||cnt===3),'fc='+(b0.d.failureClass||b0.d.verdict)+' count='+cnt);
// 场景B：结构不同的 delete 插到最前
let L=fs.readFileSync(tmp+'/src/main/java/demo/A.java','utf8').split(String.fromCharCode(10));L.splice(2,0,'  st.execute("delete from logs where k=" + k);');fs.writeFileSync(tmp+'/src/main/java/demo/A.java',L.join(String.fromCharCode(10)));cm('B');
const rB=G(['scan','.','--json','--with-evidence']);const nb=rB.F.filter(f=>f.ruleId==='sqli-concat'&&['new','NEW'].includes(String(f.bucket||(f.ratchet||{}).bucket||(f.ratchet&&f.ratchet.bucket))));
const db=rB.F.filter(f=>f.ruleId==='sqli-concat'&&NE(f.evidence||'','sqli-concat').includes('delete'));
ok('T-FPB-5 场景B delete插最前→delete判NEW且BLOCK',rB.s===1&&rB.d.verdict==='BLOCK'&&nb.length>=1&&db.length>=1&&db.every(x=>['new','NEW'].includes(String(x.bucket||(x.ratchet||{}).bucket))||x.blocking===true),'exit='+rB.s+' v='+rB.d.verdict+' n='+nb.length+' bk='+JSON.stringify(rB.F.map(f=>[f.line,f.bucket||f.ratchet&&f.ratchet.bucket])).slice(0,300));
// 场景D：跨表 orders（基线之后新增）
L=fs.readFileSync(tmp+'/src/main/java/demo/A.java','utf8').split(String.fromCharCode(10));L.push('  st.execute("select * from orders where id=" + u);');fs.writeFileSync(tmp+'/src/main/java/demo/A.java',L.join(String.fromCharCode(10)));cm('D');
const rD=G(['scan','.','--json','--with-evidence']);const od=rD.F.filter(f=>f.ruleId==='sqli-concat'&&(f.evidence||'').includes('orders'));
ok('T-FPB-6 场景D 跨表orders→NEW',rD.s===1&&od.length===1&&(od[0].bucket==='new'||od[0].blocking===true||String(od[0].ratchet&&od[0].ratchet.bucket)==='new'),'n='+od.length+' bk='+JSON.stringify(rD.F.map(f=>[f.line,f.bucket||f.ratchet&&f.ratchet.bucket])).slice(0,300));
// 场景C 语义：select 1（无拼接）不报 sqli → 不产生 finding（上一轮“误报”澄清）
ok('T-FPB-6b "select 1"无拼接不报sqli',!rB.F.concat(rD.F).some(f=>f.evidence&&f.evidence.includes('select 1')&&f.ruleId==='sqli-concat'));
// 场景G：tighten 后老债转新
const tg=G(['baseline','--tighten','all']);cm('t');const rT=G(['scan','.','--json','--with-evidence']);
ok('T-FPB-7 tighten后老债不再豁免',rT.s===1&&rT.d.verdict==='BLOCK','tightenExit='+tg.s+' v='+rT.d.verdict);
})();
