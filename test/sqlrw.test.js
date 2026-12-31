/* T-SQLRW · v0.2.21 跨行 SQL 参数化改写（builtin）+ 回归全量入口 */
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), crypto = require('crypto');
const ROOT = path.join(__dirname, '..'), RDir = path.join(ROOT, 'rules');
const SR = require('../src/sqlrewrite');
const { scanRepo } = require('../src/scan');
const { sh } = require('./shell');
const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
let P = 0, F = 0; const FAILS = [];
function ok(n, c, e) { c ? P++ : F++; if (!c) FAILS.push(n); process.stdout.write((c ? '✔ ' : '✘ ') + n + (c ? '' : '  [' + e + ']\n')); }
function repo(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gsq-'));
  fs.mkdirSync(path.join(d, 'src', 'main', 'java', 'd'), { recursive: true }); fs.mkdirSync(path.join(d, 'src', 'test', 'java', 'd'), { recursive: true });
  fs.writeFileSync(path.join(d, 'pom.xml'), '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>d</groupId><artifactId>d</artifactId><version>1</version></project>\n');
  fs.writeFileSync(path.join(d, '.gitignore'), '.galamoth/\nreports/\n');
  for (const k in files) fs.writeFileSync(path.join(d, k), files[k]);
  sh('git init -q && git config user.email t@t && git config user.name t && git add -A && git commit -qm i', d); return d;
}
const T = 'import org.junit.*; public class %sTest { @Test public void t(){ org.junit.Assert.assertTrue(true);} }\n';
const sqliScan = d => (scanRepo(d, { rulesDir: RDir, suppressSet: new Set(), trustRepo: true }).findings || []).filter(f => /sqli/.test(f.ruleId));

// ---- 单元：planCrossLine ----
const L1 = ['package d;', 'import java.sql.*;', 'public class A {',
  '  ResultSet go(Connection c, String name, int age) throws Exception {',
  '    String q = "select * from users where name=\'" + name + "\' and age=" + age;',
  '    Statement st = c.createStatement();', '    ResultSet rs = st.executeQuery(q);', '    return rs;', '  }', '}'];
const p1 = SR.planCrossLine(L1.slice(), 5, 'sqli-concat');
ok('T-SQLRW-1 识别 2 个绑定变量 + ? 占位 SQL', p1.ok && p1.meta.nvars === 2 && p1.meta.sql === "select * from users where name=? and age=?", JSON.stringify(p1.meta));
const mk=[...p1.edits].sort((a,b)=>a.idx-b.idx);
ok('T-SQLRW-2 三处编辑：赋值/第5行→prepare+setObject×2/第7行 sink 去参',
  p1.ok && p1.edits.length===3 && mk[0].idx===4 && /自动修复/.test(mk[0].lines[0]) && mk[1].idx===5 && mk[1].lines.length===3 && mk[1].lines[0].includes('c.prepareStatement("select * from users where name=? and age=?")') && mk[1].lines[1].includes('setObject(1, name)') && mk[1].lines[2].includes('setObject(2, age)') && mk[2].idx===6 && mk[2].lines[0].trim()==='ResultSet rs = st.executeQuery();', JSON.stringify(mk))
// 安全拒绝：单行形态
const p2 = SR.planCrossLine(['    String q = "select * from t where id=" + n; Statement s = c.createStatement(); s.execute(q);'], 1, 'sqli-concat');
ok('T-SQLRW-3 单行内联形态拒绝改写（不造假绿）', !p2.ok);
// 安全拒绝：找不到 createStatement
const p3 = SR.planCrossLine(['package d;', 'import java.sql.*;', 'String q = "select * from t where a=" + a;', 'x.st.executeQuery(q);'], 3, 'sqli-concat');
ok('T-SQLRW-4 连接来源不明拒绝（不猜）', !p3.ok && /createStatement/.test(p3.why));
// 安全拒绝：纯 prepareStatement 参数化（不该动）
const p4 = SR.planCrossLine(['    ps = c.prepareStatement("select * from t where id=?");'], 1, 'sqli-concat');
ok('T-SQLRW-5 已参数化(?)不改写', !p4.ok);
// 引号失衡拒绝
const p5 = SR.planCrossLine(['    String q = "select * from t where a=" + a + " and b=\'x";', 'st.execute(q);'], 1, 'sqli-concat');
ok('T-SQLRW-6 引号失衡拒绝', !p5.ok);
// 接收者前缀（this.st）拒绝：避免生成非法 `PreparedStatement this.st = ...`
const p6 = SR.planCrossLine(['import java.sql.*;', '    String q = "select * from t where a=" + a;', '    this.st = c.createStatement();', '    this.st.executeQuery(q);'], 2, 'sqli-concat');
ok('T-SQLRW-6b 带接收者前缀(this.st)拒绝改写', !p6.ok && /接收者前缀/.test(p6.why), JSON.stringify(p6));
// 缺 java.sql.PreparedStatement 导入拒绝
const p7 = SR.planCrossLine(['    String q = "select * from t where a=" + a;', '    Statement st = c.createStatement();', '    st.executeQuery(q);'], 1, 'sqli-concat');
ok('T-SQLRW-6c 缺 PreparedStatement 导入拒绝改写', !p7.ok && /导入/.test(p7.why), JSON.stringify(p7));

// ---- 落盘 + 复扫 ----
const body = n => 'package d;\nimport java.sql.*;\npublic class A {\n  ResultSet go(Connection c' + n + ', String name' + n + ') throws Exception {\n' +
  '    String q = "select * from users where name=\'" + name' + n + " + \"' order by id\";\n    Statement st = c.createStatement();\n    ResultSet rs = st.executeQuery(q);\n    return rs;\n  }\n}\n";
const dA = repo({ 'src/main/java/d/A.java': body(''), 'src/test/java/d/ATest.java': T.replace('%s', 'A') });
const before = sqliScan(dA);
const rr = SR.rewriteFile(dA, 'src/main/java/d/A.java', before[0].line, 'sqli-concat');
const afterSrc = fs.readFileSync(path.join(dA, 'src/main/java/d/A.java'), 'utf8');
const after = sqliScan(dA);
ok('T-SQLRW-7 预处理漏洞存在且改写成功', before.length >= 1 && rr.changed, 'before=' + before.length + ' ' + rr.detail);
ok('T-SQLRW-8 改写后复扫 sqli=0 且无 "+\\s*变量 拼接', after.length === 0 && !/"\s*\+/.test(afterSrc), 'after=' + after.length + '\n' + afterSrc);
ok('T-SQLRW-9 生成 setObject 绑定 + 备份到 .galamoth/apply-backup', /setObject\(1, name\)/.test(afterSrc) && fs.existsSync(path.join(dA, '.galamoth', 'apply-backup')));
// 无测试 → 拒绝
const dB = repo({ 'src/main/java/d/B.java': body('B'), 'src/test/java/d/UnrelatedTest.java': 'public class UnrelatedTest {}' });
const rrB = SR.rewriteFile(dB, 'src/main/java/d/B.java', 5, 'sqli-concat');
ok('T-SQLRW-10 无 *Test/assert → 不改写', !rrB.changed && sha(path.join(dB, 'src/main/java/d/B.java')) === crypto.createHash('sha256').update(body('B')).digest('hex'));

// ---- 端到端：fix --apply --engine=builtin ----
const dE = repo({ 'src/main/java/d/E.java': body(''), 'src/test/java/d/ETest.java': T.replace('%s', 'E') });
cp.spawnSync(process.execPath, [path.join(ROOT, 'bin/galamoth'), 'dispose', '--class', 'NO_RED_BASELINE', 'send_to_ai', '--reason', 'sqlrw 端到端', '--ttl', '30', '.'], { cwd: dE, encoding: 'utf8', env: { ...process.env, GALAMOTH_FIXTURE_ROOT: os.tmpdir() } });
const { runApply } = require('../src/apply');
const re = runApply(dE, { unit: 'file', engine: 'builtin', rulesDir: RDir, trustRepo: true, noTest: true, timeoutMs: 60000 });
const eSrc = fs.readFileSync(path.join(dE, 'src/main/java/d/E.java'), 'utf8');
ok('T-SQLRW-11 apply 接受：exit0 + getenv/prepareStatement + 已 commit',
  re.exitCode === 0 && /prepareStatement\(/.test(eSrc) && sh('git log --oneline -1', dE).stdout.includes('galamoth apply') && sqliScan(dE).length === 0, 'exit=' + re.exitCode + ' sqli=' + sqliScan(dE).length);
ok('T-SQLRW-12 报告无 SQL 原拼接明文泄漏（只显示脱敏结构）', !/name=\'\" \+/.test(re.report));

// 回归：单行形态在 builtin 下仍不改写（T-BUILTIN-6 精神）
const dS = repo({ 'src/main/java/d/S.java': 'public class S { void f(java.sql.Statement s, java.sql.Connection c, String n) throws Exception { s.execute("select * from t where id=" + n); } }\n', 'src/test/java/d/STest.java': T.replace('%s', 'S') });
const pS = SR.planCrossLine(fs.readFileSync(path.join(dS, 'src/main/java/d/S.java'), 'utf8').split('\n'), 1, 'sqli-concat');
ok('T-SQLRW-13 回归：单行 sqli 仍拒绝（交 AI/人工）', !pS.ok);

// T-SQLRW-14 回归：组合 SQL 占位符数 == setObject 绑定数，且无引号包裹的 '?'
{ const sql = p1.meta.sql;
  const allEdits = p1.edits.flatMap(e => e.lines);
  const nBind = allEdits.filter(l => /setObject\(\d+,\s*\w+\)/.test(l)).length;
  const nQ = (sql.match(/\?/g) || []).length;
  ok('T-SQLRW-14 占位符'+nQ+'==绑定'+nBind+' 无引号?',
     p1.ok && sql === 'select * from users where name=? and age=?' && nQ === 2 && nBind === 2 && !sql.includes("'?'"),
     sql + ' || ' + allEdits.join(' / '));
}
process.stdout.write(`=== sqlrw ${P} passed, ${F} failed ===
`);
if (F) { console.log('FAILED: ' + FAILS.join(', ')); process.exitCode = 1; }
