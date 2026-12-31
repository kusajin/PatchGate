'use strict';
// P2 与命令缺口回归：CVE 解析 / CLI 参数 / 元数据 / G0 / consent / 版本 / apply results / 基础动词
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'galamoth');
const ENV = {
  ...process.env,
  GALAMOTH_RULES_DIR: path.join(ROOT, 'rules'),
  GALAMOTH_ACCEPT_TERMS: '1',
  GALAMOTH_NO_ENHANCE: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t'
};
let P = 0, F = 0;
const ok = (n, c, info) => { c ? P++ : F++; console.log((c ? '✔ ' : '✘ ') + n + (c ? '' : '   ← ' + info)); };
const call = (args, cwd, extraEnv) => {
  const e = { ...ENV, ...extraEnv };
  if (extraEnv && extraEnv.GALAMOTH_ACCEPT_TERMS === null) delete e.GALAMOTH_ACCEPT_TERMS;
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env: e, encoding: 'utf8' });
};
const gj = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };
const cleanup = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} };
function mkRepo(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'galamoth-reg-'));
  const g = (...a) => spawnSync('git', a, { cwd: d, env: ENV, stdio: 'ignore' });
  for (const [rel, txt] of Object.entries(files || {})) {
    const p = path.join(d, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, txt);
  }
  g('init', '-q'); g('config', 'core.autocrlf', 'false'); g('add', '-A'); g('commit', '-qm', 'init');
  return { d, g };
}

try {
  // ---- CVE 解析（P2）----
  const S = require('../src/scan');
  ok('T-REG-CVE-1 npm 精确版提取/范围版忽略',
    JSON.stringify(S.parseNpmDeps('{"dependencies":{"lodash":"4.17.20","minimist":"^1.2.5","x":"file:../x"}}')) ===
    JSON.stringify([{ eco: 'npm', ga: 'lodash', ver: '4.17.20' }]), 'parseNpmDeps');
  ok('T-REG-CVE-2 requirements / go.mod 解析',
    S.parseRequirementsDeps('Flask==1.0.2\nDjango>=2\n# c\n').length === 1 &&
    S.parseGoModDeps('module m v1.0.0\nrequire (\n  github.com/a/b v1.2.3\n)\n').length === 1, 'deps');
  let { d, g } = mkRepo({
    'package.json': JSON.stringify({ dependencies: { lodash: '4.17.20', minimist: '1.2.5' } }) + '\n',
    'src/A.java': 'public class A {}\n'
  });
  let r = call(['scan', '--json'], d);
  let j = gj(path.join(d, '.galamoth', 'galamoth-report.json')) || (() => { try { return JSON.parse(r.stdout); } catch (e) { return null; } })();
  const cves = (j && j.findings || []).filter(f => f.ruleId === 'cve-dependency').map(f => f.artifact).sort();
  ok('T-REG-CVE-3 package.json npm CVE 端到端命中', cves.join(',') === 'lodash,minimist', cves.join(','));
  cleanup(d);

  // ---- CLI 参数（P2）----
  ({ d } = mkRepo({ 'src/A.java': 'public class A {}\n' }));
  ok('T-REG-CLI-1 未知 flag → exit 2', call(['scan', '.', '--bogus'], d).status === 2);
  ok('T-REG-CLI-2 --engine=dry → exit 2', call(['apply', '--engine=dry', '.'], d).status === 2);
  ok('T-REG-CLI-3 --rules-dir 缺 lock → exit 2', call(['scan', '.', '--rules-dir', d], d).status === 2);
  const tamperedRules = fs.mkdtempSync(path.join(os.tmpdir(), 'galamoth-rules-'));
  fs.cpSync(path.join(ROOT, 'rules'), tamperedRules, { recursive: true });
  fs.writeFileSync(path.join(tamperedRules, 'common', 'cve.json'), '{}\n');
  r = call(['scan', '.', '--rules-dir', tamperedRules, '--json'], d);
  let rj = null; try { rj = JSON.parse(r.stdout); } catch (e) {}
  ok('T-REG-CLI-4 --rules-dir 透传 G0 篡改检测→24', r.status === 24 && rj && rj.failureClass === 'RULES_TAMPERED', 'exit=' + r.status);
  r = call(['scan', '.', '--rules-dir=' + path.join(ROOT, 'rules'), '--json'], d);
  ok('T-REG-CLI-5 --rules-dir= 等号写法正常', r.status === 0, 'exit=' + r.status);
  cleanup(d); cleanup(tamperedRules);

  // ---- --builtin 与 apply results 去重 ----
  ({ d, g } = mkRepo({
    'src/main/java/A.java': 'package a; public class A { String password = "root1234567890"; }\n',
    'src/test/java/ATest.java': 'package a; public class ATest { @org.junit.Test public void t(){ org.junit.Assert.assertTrue(true); } }\n'
  }));
  r = call(['apply', '--builtin', '--no-test', '--json'], d);
  let aj = null; try { aj = JSON.parse(r.stdout); } catch (e) {}
  ok('T-REG-CLI-6 --builtin 生效并接受修复', r.status === 0 && aj && aj.accepted === 1 && /System\.getenv/.test(fs.readFileSync(path.join(d, 'src/main/java/A.java'), 'utf8')),
    'exit=' + r.status + ' out=' + r.stdout.slice(0, 120));
  ok('T-REG-APPLY-1 apply results 每项有 status（无 undefined 行）',
    !!(aj && aj.results.length === 1 && aj.results.every(x => !!x.status) && !/\| undefined \|/.test(aj.report)), JSON.stringify(aj && aj.results));
  cleanup(d);

  // ---- 元数据口径（P2）----
  const meta = gj(path.join(ROOT, 'rules', '_meta', 'disposition-order.json'));
  const { defaultBlocking } = require('../src/classify');
  ok('T-REG-META-1 7 类 blocking 与分类器一致',
    meta && meta.order.length === 7 && meta.order.every(o => o.blocking === defaultBlocking(o.disposition)), 'mismatch');
  ({ d } = mkRepo({
    'pom.xml': '<project><build><plugins><plugin><artifactId>maven-antrun-plugin</artifactId></plugin></plugins></build></project>\n',
    'src/A.java': 'public class A {}\n'
  }));
  r = call(['scan', '--trust-repo', '--json'], d);
  let sj = null; try { sj = JSON.parse(r.stdout); } catch (e) {}
  ok('T-REG-META-2 SUSPICIOUS_BUILD 不进 finding 流',
    !!(sj && !(sj.findings || []).some(f => f.disposition === 'SUSPICIOUS_BUILD')), 'found');
  cleanup(d);

  // ---- G0 rename / 工具目录（P2）----
  ({ d, g } = mkRepo({ '.galamoth/keep.json': '{}\n', 'src/A.java': 'public class A {}\n' }));
  fs.writeFileSync(path.join(d, '.galamoth', 'extra.json'), '{}\n');
  ok('T-REG-G0-1 工具目录新增不触发 26', call(['doctor'], d).status === 0);
  g('mv', 'src/A.java', '.galamoth/A.java');
  r = call(['doctor', '--json'], d);
  let dj = null; try { dj = JSON.parse(r.stdout); } catch (e) {}
  ok('T-REG-G0-2 rename 源码→工具目录仍判脏 26', r.status === 26 && dj && dj.failureClass === 'DIRTY_WORKTREE', 'exit=' + r.status);
  cleanup(d);

  // ---- consent（P2）----
  const { TERMS } = require('../src/consent');
  ok('T-REG-CONSENT-1 条款指纹位数与实际一致（前 8 位）', /sha256 前 8 位/.test(TERMS));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'galamoth-home-'));
  ({ d } = mkRepo({ 'sub/A.java': 'public class A {}\n' }));
  // os.homedir() 在 POSIX 读 HOME、Windows 读 USERPROFILE；两者都要隔离，避免 CI runner 的全局同意记录污染测试
  const noTermsEnv = { HOME: fakeHome, USERPROFILE: fakeHome, GALAMOTH_ACCEPT_TERMS: null };
  r = call(['scan', '--json'], d, noTermsEnv);
  ok('T-REG-CONSENT-2 无同意记录且无 --accept-terms → exit 28', r.status === 28, 'exit=' + r.status);
  r = call(['scan', 'sub', '--accept-terms', '--json'], d, noTermsEnv);
  ok('T-REG-CONSENT-3 子目录首扫 exit 非26 且 first-use 落 git 根',
    r.status !== 26 && fs.existsSync(path.join(d, '.galamoth', 'first-use.json')) && !fs.existsSync(path.join(d, 'sub', '.galamoth', 'first-use.json')),
    'exit=' + r.status);
  cleanup(d); cleanup(fakeHome);

  // ---- 版本统一（P2）----
  const ver = require('../package.json').version;
  const { toMarkdown, toJson } = require('../src/report');
  const dummy = { verdict: 'PARTIAL', exitCode: 0, coverage: {}, stats: {}, counts: {}, findings: [] };
  ok('T-REG-VER-1 报告 md/json 版本号读取 package.json',
    new RegExp('galamoth v' + ver.replace(/\./g, '\\.')).test(toMarkdown(dummy)) &&
    JSON.parse(toJson(dummy)).version === ver, ver);

  // ---- --check-baseline（此前无断言）----
  ({ d, g } = mkRepo({ 'src/A.java': 'public class A { void f(String n){ st.execute("select * from u where id=" + n); } }\n' }));
  call(['baseline', '--write'], d);
  g('add', '-A'); g('commit', '-qm', 'base');
  const bpath = path.join(d, '.galamoth', 'baseline.json');
  const bj = gj(bpath); bj.entries['injected:fp'] = { ruleId: 'sqli-concat', count: 1, since: new Date().toISOString() };
  fs.writeFileSync(bpath, JSON.stringify(bj, null, 2) + '\n');
  g('add', '-A'); g('commit', '-qm', 'tamper');
  r = call(['scan', '--check-baseline', '--base', 'HEAD~1', '--json'], d);
  let bjRes = null; try { bjRes = JSON.parse(r.stdout); } catch (e) {}
  ok('T-REG-BASE-1 --check-baseline 基线篡改→exit 30', r.status === 30 && bjRes && bjRes.failureClass === 'BASELINE_TAMPERED', 'exit=' + r.status);
  cleanup(d);

  // ---- 基础动词：init / ignore / explain ----
  ({ d, g } = mkRepo({ 'rules/_meta/template.json': '{}\n', 'src/A.java': 'public class A { void f(String n){ st.execute("select * from u where id=" + n); } }\n' }));
  r = call(['init'], d);
  ok('T-REG-CMD-1 init 预览不写 lock', r.status === 0 && /将写入 rules\/_meta\/rules\.lock/.test(r.stdout) && !fs.existsSync(path.join(d, 'rules/_meta/rules.lock')));
  r = call(['init', '--confirm'], d);
  ok('T-REG-CMD-2 init --confirm 写 lock', r.status === 0 && fs.existsSync(path.join(d, 'rules/_meta/rules.lock')));
  g('add', '-A'); g('commit', '-qm', 'rules-lock');
  r = call(['ignore', '--rule', 'sqli-concat@src/A.java', '--reason', '人工复核', '--ttl', '30d', '--confirm'], d);
  const sup = gj(path.join(d, '.galamoth', 'suppress.json'));
  ok('T-REG-CMD-3 ignore --rule --confirm 写 suppress.json', r.status === 0 && !!(sup && sup.entries && sup.entries.some(e => e.ruleId === 'sqli-concat')), 'exit=' + r.status + ' ' + r.stdout.slice(0, 120));
  r = call(['scan', '--json'], d);
  ok('T-REG-CMD-4 ignore 后扫描不阻断', r.status === 0, 'exit=' + r.status);
  r = call(['explain', 'sqli-concat'], d);
  ok('T-REG-CMD-5 explain 输出归宿', r.status === 0 && /归宿=SUPPRESSED|归宿=/.test(r.stdout), r.stdout.slice(0, 120));
  cleanup(d);
} finally {}

console.log('=== regress ' + P + ' passed, ' + F + ' failed ===');
process.exitCode = F ? 1 : 0;
