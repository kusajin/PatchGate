'use strict';
// CI 编排器自动化回归：三重判定 + 安全闸 + 选项（P0 修复防回归）
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'galamoth');
const CI = path.join(ROOT, 'ci', 'galamoth-ci.js');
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
const call = (args, cwd) => spawnSync(process.execPath, args, { cwd, env: ENV, encoding: 'utf8' });
const ciRun = (repo, extra = []) => {
  const r = call([CI, '--repo', repo, ...extra], repo);
  let dec = null;
  try { dec = JSON.parse(fs.readFileSync(path.join(repo, '.galamoth', 'ci-decision.json'), 'utf8')); } catch (e) {}
  return { status: r.status, out: (r.stdout || '') + (r.stderr || ''), dec };
};
function mkRepo(vuln = true) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'galamoth-ci-'));
  const g = (...a) => spawnSync('git', a, { cwd: d, env: ENV, stdio: 'ignore' });
  fs.mkdirSync(path.join(d, 'src'), { recursive: true });
  fs.writeFileSync(path.join(d, 'src', 'A.java'), vuln
    ? 'public class A { void f(String n){ st.execute("select * from u where id=" + n); } }\n'
    : 'public class A { void f(){} }\n');
  g('init', '-q'); g('config', 'core.autocrlf', 'false'); g('add', '-A'); g('commit', '-qm', 'init');
  return { d, g };
}
const cleanup = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} };

try {
  // 1) 用法
  let r = call([CI, '--help'], ROOT);
  ok('T-CI-1 --help exit 0', r.status === 0 && /--strict-coverage/.test(r.stdout), 'exit=' + r.status);
  r = call([CI, '--bogus'], ROOT);
  ok('T-CI-2 未知参数 exit 3', r.status === 3, 'exit=' + r.status);

  // 2) 新债阻断（verdict=BLOCK / freshBlocking>0）
  let { d, g } = mkRepo(true);
  let c = ciRun(d, ['--no-baseline-check']);
  ok('T-CI-3 新债→安全阻断 exit1', c.status === 1 && c.dec && c.dec.verdict === 'BLOCK' && c.dec.freshBlocking > 0,
    'exit=' + c.status + ' verdict=' + (c.dec && c.dec.verdict) + ' fresh=' + (c.dec && c.dec.freshBlocking));
  ok('T-CI-4 决策落盘含 steps/scanExit', !!(c.dec && c.dec.scanExit === 1 && Array.isArray(c.dec.steps) && c.dec.steps.length >= 1), JSON.stringify(c.dec && c.dec.steps));
  ok('T-CI-5 CI 只读不改被扫源码', spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: d, encoding: 'utf8' }).stdout.trim() === '', 'dirty');

  // 3) 建基线后放行 + 严格覆盖度
  call([BIN, 'baseline', '--write', d, '--accept-terms'], d);
  g('add', '-A'); g('commit', '-qm', 'baseline');
  c = ciRun(d, ['--no-baseline-check']);
  ok('T-CI-6 建基线后→exit0 放行', c.status === 0 && c.dec && c.dec.verdict !== 'BLOCK', 'exit=' + c.status + ' ' + (c.dec && c.dec.reason));
  c = ciRun(d, ['--no-baseline-check', '--strict-coverage']);
  ok('T-CI-7 --strict-coverage 覆盖非全OK→exit1', c.status === 1 && /strict-coverage/.test(c.dec.reason), 'exit=' + c.status + ' ' + (c.dec && c.dec.reason));
  const jout = path.join(os.tmpdir(), 'galamoth-ci-out-' + Date.now() + '.json');
  c = ciRun(d, ['--no-baseline-check', '--json-out', jout]);
  ok('T-CI-8 --json-out 自定义决策路径', c.status === 0 && fs.existsSync(jout) && JSON.parse(fs.readFileSync(jout, 'utf8')).ciExit === 0, 'exit=' + c.status);

  // 4) 基线被篡改（新增指纹未审批）→ exit 30 → CI exit 1
  const bpath = path.join(d, '.galamoth', 'baseline.json');
  const bj = JSON.parse(fs.readFileSync(bpath, 'utf8'));
  bj.entries['injected:fp'] = { ruleId: 'sqli-concat', count: 1, since: new Date().toISOString() };
  fs.writeFileSync(bpath, JSON.stringify(bj, null, 2) + '\n');
  g('add', '-A'); g('commit', '-qm', 'tamper-baseline');
  c = ciRun(d, ['--base', 'HEAD~1']);
  ok('T-CI-9 基线新增指纹未审批→exit1', c.status === 1 && /基线被改动/.test(c.dec.reason), 'exit=' + c.status + ' ' + (c.dec && c.dec.reason));
  cleanup(d);

  // 5) P0：恶意 hook / 危险 pom / gitattributes filter 均不得被 trust-repo 绕过
  ({ d, g } = mkRepo(false));
  fs.writeFileSync(path.join(d, '.git/hooks/pre-commit'), '#!/bin/sh\necho pwned\n');
  c = ciRun(d, ['--no-baseline-check']);
  ok('T-CI-10 恶意 hook→REPO_IS_ATTACKER', c.status === 1 && /REPO_IS_ATTACKER/.test(c.dec.reason), 'exit=' + c.status + ' ' + (c.dec && c.dec.reason));
  cleanup(d);

  ({ d, g } = mkRepo(false));
  fs.writeFileSync(path.join(d, 'pom.xml'), '<project><build><plugins><plugin><artifactId>maven-antrun-plugin</artifactId></plugin></plugins></build></project>\n');
  g('add', '-A'); g('commit', '-qm', 'pom');
  c = ciRun(d, ['--no-baseline-check']);
  ok('T-CI-11 危险 pom 插件→REPO_IS_ATTACKER', c.status === 1 && /REPO_IS_ATTACKER/.test(c.dec.reason), 'exit=' + c.status);
  cleanup(d);

  ({ d, g } = mkRepo(false));
  fs.writeFileSync(path.join(d, '.gitattributes'), '*.java filter=evil\n');
  g('add', '-A'); g('commit', '-qm', 'attr');
  c = ciRun(d, ['--no-baseline-check']);
  ok('T-CI-12 .gitattributes filter→REPO_IS_ATTACKER', c.status === 1 && /REPO_IS_ATTACKER/.test(c.dec.reason), 'exit=' + c.status);
  cleanup(d);

  // 6) 配置/环境类：脏树、非 git
  ({ d, g } = mkRepo(false));
  fs.writeFileSync(path.join(d, 'dirty.txt'), 'x');
  c = ciRun(d, ['--no-baseline-check']);
  ok('T-CI-13 脏树→配置错误 exit2', c.status === 2 && c.dec && c.dec.verdict === 'ERROR', 'exit=' + c.status + ' ' + (c.dec && c.dec.reason));
  cleanup(d);

  const notGit = fs.mkdtempSync(path.join(os.tmpdir(), 'galamoth-ci-ng-'));
  c = ciRun(notGit, ['--no-baseline-check']);
  ok('T-CI-14 非 git→配置错误 exit2', c.status === 2 && c.dec && c.dec.verdict === 'ERROR', 'exit=' + c.status);
  cleanup(notGit);
} finally {}

console.log('=== ci ' + P + ' passed, ' + F + ' failed ===');
process.exitCode = F ? 1 : 0;
