/* T-BUILTIN · builtin 自动修复引擎（离线、确定性、verify 说了算） */
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), crypto = require('crypto');
const ROOT = path.join(__dirname, '..'), RDir = path.join(ROOT, 'rules');
const { sh } = require('./shell');
let P = 0, F = 0;
function ok(n, c, e) { c ? P++ : F++; process.stdout.write((c ? '✔ ' : '✘ ') + n + (c ? '' : '  [' + e + ']\n')); }
const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

function repo(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gbx-'));
  fs.mkdirSync(path.join(d, 'src', 'main', 'java', 'd'), { recursive: true }); fs.mkdirSync(path.join(d, 'src', 'test', 'java'), { recursive: true });
  fs.writeFileSync(path.join(d, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion><groupId>g</groupId><artifactId>a</artifactId><version>1</version>\n<dependencies><dependency><groupId>org.apache.logging.log4j</groupId><artifactId>log4j-core</artifactId><version>2.14.1</version></dependency></dependencies></project>\n');
  for (const k in files) fs.writeFileSync(path.join(d, k), files[k]);
  sh('git init -q && git config user.email t@t && git config user.name t && git add -A && git commit -qm i', d); return d;
}
const sec = 'String k = "qaz7ZR3!pvLm9x@2wY";';
function run(d, extra) { const { runApply } = require('../src/apply'); return runApply(d, Object.assign({ unit: 'file', engine: 'builtin', rulesDir: RDir, trustRepo: true, noTest: true, timeoutMs: 30000 }, extra || {})); }

// 1 密钥 + 测试 → 真修并被接受
const d1 = repo({ 'src/main/java/d/Cfg.java': 'public class Cfg { void f(){ ' + sec + '; System.out.println(k);} }\n', 'src/test/java/CfgTest.java': 'public class CfgTest { @org.junit.Test public void t(){ org.junit.Assert.assertTrue(true);} }\n' });
const r1 = run(d1); const c1 = fs.readFileSync(path.join(d1, 'src/main/java/d/Cfg.java'), 'utf8');
ok('T-BUILTIN-1 密钥→System.getenv 且 verify PASS 接受', r1.exitCode === 0 && r1.json.accepted >= 1 && /System\.getenv\(/.test(c1), 'exit=' + r1.exitCode + ' ' + c1.slice(0, 120));
ok('T-BUILTIN-2 修复后无密钥明文', !c1.includes('qaz7ZR3') && !r1.report.includes('qaz7ZR3'));
ok('T-BUILTIN-3 修复已 git 提交', sh('git log --oneline -1', d1).stdout.includes('galamoth'));

// 4 密钥但没有测试 → 拒绝改写、原文件一个字不动、不假绿
const orig4 = 'public class C4 { void f(){ ' + sec + '; System.out.println(k);} }\n';
const d4 = repo({ 'src/main/java/d/C4.java': orig4 });
const r4 = run(d4); const c4 = fs.readFileSync(path.join(d4, 'src/main/java/d/C4.java'), 'utf8');
ok('T-BUILTIN-4 无测试→不改写 exit25', r4.exitCode === 25 && c4 === orig4 && (r4.json.builtinManual || []).length >= 1, 'exit=' + r4.exitCode + ' changed=' + (c4 !== orig4));

// 6 SQL 拼接 + 测试 → builtin 不造假绿：不写入、exit25、被列进需人工
const orig6 = 'public class D6 { void f(String n){ String q = "select * from users where name=" + n; Statement s = c.createStatement(); s.execute(q); } }\n';
const d6 = repo({ 'src/main/java/d/D6.java': orig6, 'src/test/java/D6Test.java': 'public class D6Test { @org.junit.Test public void t(){ org.junit.Assert.assertTrue(true);} }\n' });
const r6 = run(d6); const c6 = fs.readFileSync(path.join(d6, 'src/main/java/d/D6.java'), 'utf8');
ok('T-BUILTIN-6 SQL 不假修（原文件不变，exit25）', r6.exitCode === 25 && c6 === orig6 && (r6.json.builtinManual || []).some(x => /sqli|injection/.test(x.rule)), 'exit=' + r6.exitCode + ' ' + JSON.stringify(r6.json.builtinManual));

// 8 同文件密钥(能修)+SQL(修不了)：密钥修好被接受，SQL 留人工
const mix = 'public class M8 { void g(String n){ ' + sec + '; String q="select * from users where id="+n; Statement s=c.createStatement(); s.execute(q); System.out.println(k+q);} }\n';
const d8 = repo({ 'src/main/java/d/M8.java': mix, 'src/test/java/M8Test.java': 'public class M8Test { @org.junit.Test public void t(){ org.junit.Assert.assertTrue(true);} }\n' });
const r8 = run(d8); const c8 = fs.readFileSync(path.join(d8, 'src/main/java/d/M8.java'), 'utf8');
ok('T-BUILTIN-8 混合文件：密钥修掉且保留 SQL 行', r8.exitCode === 0 && /System\.getenv/.test(c8) && /createStatement/.test(c8), 'exit=' + r8.exitCode);
const r8b = sh('GALAMOTH_NO_ENHANCE=1 node ' + path.join(ROOT, 'bin/galamoth') + ' scan . --accept-terms --trust-repo --no-enhance; echo EXIT=$?', d8).stdout;
ok('T-BUILTIN-8b 复扫：密钥类不再命中（SQL/依赖仍会报）', !/secret-(hardcoded|entropy)@M8\.java/.test(r8b) && !/Missing/.test(r8b), r8b.split('\n').filter(l => /M8\.java/.test(l)).join(' | ').slice(0, 200));

// 10 dry-run 零改动
const orig10 = 'public class D10 { void f(){ ' + sec + '; System.out.println(k);} }\n';
const d10 = repo({ 'src/main/java/d/D10.java': orig10, 'src/test/java/D10Test.java': 'public class D10Test { @org.junit.Test public void t(){ org.junit.Assert.assertTrue(true);} }\n' });
const r10 = run(d10, { dryRun: true });
ok('T-BUILTIN-10 dry-run exit0 且零改动', r10.exitCode === 0 && sha(path.join(d10, 'src/main/java/d/D10.java')) === crypto.createHash('sha256').update(orig10).digest('hex'));
process.stdout.write('=== builtin ' + P + ' passed, ' + F + ' failed ===\n'); process.exitCode = F ? 1 : 0;
