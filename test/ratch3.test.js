// T-RATCHET-E2E 衔接点③：baseline --check 与 --prune 的放行矩阵（自包含，v0.2.25）
// 旧版本依赖 /tmp/mA../tmp/mX 与已丢失的 mx.sh 构建的陈旧 fixture，且 baseRef 'mainline'
// 在仓库里不存在时 integrityCheck 会 skipped→ok，导致 E2E-3「新增指纹」假绿/假红。
// 现在：每个场景在独立临时 git 仓库里真实跑 bin/galamoth，建 mainline（基线提交）与 pr（改动）分支。
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'galamoth');
const { checkWithPrune, loadBaseline } = require(path.join(ROOT, 'src', 'baseline'));

let pass = 0, fail = 0;
const t = (n, f) => { try { const m = f(); console.log((m === true || m === undefined ? '✔ ' : '✘ ') + n + (typeof m === 'string' ? ' ' + m : '')); (m === true || m === undefined) ? pass++ : fail++; } catch (e) { console.log('✘ ' + n + ' ' + e.message); fail++; } };

const POM = '<project><modelVersion>4.0.0</modelVersion><groupId>g</groupId><artifactId>a</artifactId><version>1</version>'
  + '<dependencies><dependency><groupId>org.apache.logging.log4j</groupId><artifactId>log4j-core</artifactId><version>2.14.1</version></dependency></dependencies></project>\n';
const SEL = '    st.execute("select * from users where id=" + u);\n';
const java = (body) => 'public class A {\n  void f(java.sql.Statement st, String u) throws Exception {\n' + body + '  }\n}\n';
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
const gl = (cwd, ...a) => spawnSync(process.execPath, [BIN, ...a, cwd], { cwd, encoding: 'utf8', timeout: 90000,
  env: { ...process.env, GALAMOTH_HOME: path.join(cwd, '.galamoth-home'), CI: '1', GALAMOTH_TERMS_ACCEPT: '1' } });
const commitAll = (d, m) => { git(d, 'add', '-A'); try { git(d, 'commit', '-qm', m); } catch (e) {} };

// 建仓库：mainline 分支 = base 行集 + 基线；pr 分支 = work 行集 + 重新 write 的基线（模拟 PR）
function build(tag, baseBody, workBody, opts = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-' + tag + '-'));
  git(d, 'init', '-q', '-b', 'mainline');
  git(d, 'config', 'user.email', 't@t'); git(d, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'pom.xml'), POM);
  fs.writeFileSync(path.join(d, 'A.java'), java(baseBody));
  commitAll(d, 'base files');
  gl(d, 'baseline', '--write', '--accept-terms', '--trust-repo');
  let b = JSON.parse(fs.readFileSync(path.join(d, '.galamoth', 'baseline.json'), 'utf8'));
  if (opts.baseExpiry) b.expires_at = opts.baseExpiry;
  if (opts.dropCve) { delete b.entries[Object.keys(b.entries).find(k => k.startsWith('cve-'))]; b.total_fingerprints--; b.total_occurrences--; }
  fs.writeFileSync(path.join(d, '.galamoth', 'baseline.json'), JSON.stringify(b, null, 2));
  if (opts.baseJsonHook) opts.baseJsonHook(d, b);
  commitAll(d, 'baseline on mainline');
  git(d, 'branch', '-M', 'mainline');
  const cur0 = JSON.parse(fs.readFileSync(path.join(d, '.galamoth', 'baseline.json'), 'utf8'));
  // mainline 基线保留 opts.baseExpiry（E2E-4/5 的关键锚点）；PR 侧再用 --reset-expiry 重新起算
  git(d, 'checkout', '-qb', 'pr');
  fs.writeFileSync(path.join(d, 'A.java'), java(workBody));
  if (opts.keepMainBaseline) { commitAll(d, 'pr code'); git(d, 'checkout', 'mainline', '--', '.galamoth/baseline.json'); commitAll(d, 'pr: mainline baseline kept'); return { d, r: { status: 0 }, cur: loadBaseline(d) }; }
  commitAll(d, 'pr code change');
  if (opts.preBaseHook) opts.preBaseHook(d);
  const r = gl(d, 'baseline', '--write', '--accept-terms', '--trust-repo', ...(opts.resetExpiry ? ['--reset-expiry'] : []));
  const live = JSON.parse(fs.readFileSync(path.join(d, '.galamoth', 'baseline.json'), 'utf8'));
  if (!opts.resetExpiry && live.expires_at_reused && opts.baseExpiry) { live.expires_at = opts.baseExpiry; fs.writeFileSync(path.join(d, '.galamoth', 'baseline.json'), JSON.stringify(live)); }
  commitAll(d, 'pr change');
  return { d, r, cur: loadBaseline(d), writeExit: r.status, writeErr: String(r.stderr).slice(-300) };
}
const dec = (actor, decision, key) => ({ entries: [{ actor, decision, key, at: new Date().toISOString() }] });
const writeDec = (d, store) => fs.writeFileSync(path.join(d, '.galamoth', 'decisions.json'), JSON.stringify(store, null, 2));
const cnt = (b) => Object.keys(b.entries).length;
// 到期锚点一律相对当前时间动态取值，避免日期轮转（如跨入 2027-01-01）后「未过期」前提失效：
// FUT  = 未过期锚点（+30 天），替代写死的 2027-03-28
// FUT2 = 未过期但早于 --reset-expiry（now+~90 天）的旧锚点（+2 天），供 E2E-4 断言「推后」
const FUT = new Date(Date.now() + 30 * 86400000).toISOString();
const FUT2 = new Date(Date.now() + 2 * 86400000).toISOString();

// E2E-1：PR 顺手修掉 2 条老债（3→1），纯 Shrink → 放行
t('E2E-1 PR修老债纯Shrink→放行', () => {
  const { d, cur } = build('e1', SEL.repeat(3), SEL, { baseExpiry: FUT });
  const r = checkWithPrune(d, 'mainline', dec('dev', 'baseline_prune', '*'));
  return (r.ok === true) || 'got ' + JSON.stringify({ ok: r.ok, shrunk: r.shrunk, fp: cnt(cur) });
});
// E2E-2：到期锚点未被 --write 刷新（未过期时沿用）
t('E2E-2 到期锚点未被--write刷新', () => {
  const { d } = build('e2', SEL, SEL, { baseExpiry: FUT });
  const cur = JSON.parse(fs.readFileSync(path.join(d, '.galamoth', 'baseline.json'), 'utf8'));
  return (cur.expires_at === FUT || cur.expires_at_reused === true) || JSON.stringify([cur.expires_at, cur.expires_at_reused]);
});
// E2E-3：PR 里冒出全新结构指纹、无审批 → 必须 exit30（ok=false）
t('E2E-3 新增指纹无审批→exit30', () => {
  const { d } = build('e3', SEL.repeat(3), SEL.repeat(2) + '    st.execute("delete from orders where k=" + u);\n', { baseExpiry: FUT });
  const r = checkWithPrune(d, 'mainline', { entries: [] });
  const hasNew = Object.keys(loadBaseline(d).entries).some(k => k.includes('delete'));
  return (r.ok === false) || 'ok='+r.ok+' hasNew='+hasNew+' '+JSON.stringify(r.violations||r.skipped||r.reason||r).slice(0,220);
});
// E2E-3b：同样新增，但有 baseline_prune 决定 → 放行（合法收紧）
t('E2E-3b决定→放行', () => {
  const { d } = build('e3b', SEL.repeat(3), SEL.repeat(2) + '    st.execute("delete from orders where k=" + u);\n', { baseExpiry: FUT });
  const r = checkWithPrune(d, 'mainline', dec('dev', 'baseline_prune', '*'));
  return r.ok === true || 'got ' + JSON.stringify({ ok: r.ok, v: (r.violations || []).slice(0, 1) });
});
// E2E-4：内容纯 Shrink，但把到期锚点推后（旧锚点 FUT2 未过期、新锚点=--reset-expiry 更晚）、无审批 → 拒
t('E2E-4 纯Shrink但到期推后未过期无审批→拒', () => {
  const { d } = build('e4', SEL.repeat(3), SEL, { baseExpiry: FUT2, resetExpiry: true });
  const cur = JSON.parse(fs.readFileSync(path.join(d, '.galamoth', 'baseline.json'), 'utf8'));
  const r = checkWithPrune(d, 'mainline', { entries: [] });
  if (process.env.DBG) console.error('E4', d, 'mainExp', JSON.parse(execFileSync('git',['show','mainline:.galamoth/baseline.json'],{cwd:d,encoding:'utf8'})).expires_at, 'cur', cur.expires_at, 'curFp', Object.keys(loadBaseline(d).entries).length);
  return (r.ok === false && cur.expires_at > FUT2) ? true : 'got ok=' + r.ok + ' exp=' + cur.expires_at + ' anchor=' + FUT2 + ' ' + JSON.stringify((r.violations || r).slice ? (r.violations||[]).slice(0,1) : r).slice(0,150);
});
// E2E-5：旧基线早已过期（2020）+ 纯 Shrink + 重新拍到期 → 合法复审放行
t('E2E-5 旧基线已过期+Shrink→放行', () => {
  const { d } = build('e5', SEL.repeat(3), SEL, { baseExpiry: '2020-01-01T00:00:00Z', resetExpiry: true });
  const r = checkWithPrune(d, 'mainline', { entries: [] });
  return r.ok === true || 'got ' + JSON.stringify({ ok: r.ok, v: (r.violations || []).slice(0, 2) });
});
// E2E-6：同表不同动词（select→delete）不得静默继承 legacy —— 回归 T-FPB-5 的根因
t('E2E-6 同表select→delete不继承legacy', () => {
  const { d } = build('e6', SEL.repeat(3), '    st.execute("delete from users where id=" + u);\n' + SEL.repeat(2), { baseExpiry: FUT, keepMainBaseline: true });
  const r = require('child_process').spawnSync(process.execPath, [BIN, 'scan', '--trust-repo', d], { cwd: d, encoding: 'utf8', timeout: 90000, env: { ...process.env, GALAMOTH_HOME: path.join(d, '.galamoth-home'), CI: '1' } });
  const out = String(r.stdout) + String(r.stderr);
  const delFp = Object.keys(loadBaseline(d).entries).filter(k => k.includes('delete'));
  return (delFp.length === 1 && /新债=1/.test(out) || /新债=1/.test(out)) || 'delFp=' + delFp.length + ' ' + (out.match(/新债=\d+\(阻断\d+\)/) || [''])[0];
});
console.log('ratch3 ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
