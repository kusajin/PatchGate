'use strict';
// PatchGate MVP 测试：policy / yaml / diff / targets / pack / gate 端到端 / CLI
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const { runGate, EX, applySuppressions } = require('../src/patchgate/gate');
const { runTests } = require('../src/patchgate/tester');
const { validatePack, loadPack, mergePackIntoPolicy } = require('../src/patchgate/pack');
const { parseYaml } = require('../src/patchgate/yaml');
const { parseTargetsFromSarif, parseTargetsFromManifest, parseTargetsArg, loadTargetsFromFile } = require('../src/patchgate/targets');
const { parseUnifiedDiff, checkDiff, filterDiff } = require('../src/patchgate/diff');
const { loadPolicy, validatePolicy, validateModelsConstraints, DEFAULT_POLICY } = require('../src/patchgate/policy');
const { runCross, loadSpec, normalizePatch, parseVerifierDecision } = require('../src/patchgate/cross');
const { appendLedger, appendReview, latestReview, readLedger, queryLedger, verifyLedger, statsLedger, readLabels, writeLabel, hashBody, generateKeypair } = require('../src/patchgate/ledger');
const { buildBrief, renderBriefMarkdown, loadFindings } = require('../src/patchgate/brief');
const { buildDiagnostics, renderDiagnosticsMarkdown } = require('../src/patchgate/diagnostics');
const { runLoop } = require('../src/patchgate/loop');
const { runBenchmark } = require('../src/patchgate/bench');
const { redactString } = require('../src/patchgate/redact');
const { buildReport } = require('../src/patchgate/report');
const { renderPrComment } = require('../ci/pr-summary');
const { parseSarifFindings } = require('../src/patchgate/adapters');
const { PRESETS, normalizeOutput, buildScannerCommand, resolveScanners } = require('../src/patchgate/scanner-presets');
const { TOOLS: MCP_TOOLS, PROTOCOL_VERSION: MCP_PROTOCOL, handleMessage: mcpHandle } = require('../src/patchgate/mcp');
const { generateMutants, mutateLine, parseAddedLines, runMutationTesting } = require('../src/patchgate/mutation');
const { detectFormat, inspectFindings, toManifest } = require('../src/patchgate/findings');

const B = path.join(__dirname, '..');
const TMP = path.join(os.tmpdir(), 'patchgate-tests');
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* ignore */ }
fs.mkdirSync(TMP, { recursive: true });

let pass = 0, fail = 0;
const ok = (name, cond, detail) => { cond ? pass++ : fail++; console.log((cond ? '✔ ' : '✘ ') + name + (cond ? '' : '   ← ' + (detail == null ? '' : detail))); };

function git(repo, args) {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}
function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
}
function makeRepo(name, files) {
  const dir = path.join(TMP, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  writeFiles(dir, files);
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@test']);
  git(dir, ['config', 'user.name', 'test']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}
function makePatch(repo, mutate) {
  mutate(repo);
  git(repo, ['add', '-A', '-N']);
  const d = git(repo, ['diff']);
  git(repo, ['reset', '--hard', 'HEAD']);
  git(repo, ['clean', '-fd']);
  return d.stdout + '\n';
}
function writePolicy(name, obj) {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, JSON.stringify(obj, null, 2));
  return p;
}

const VULN_JAVA = `package demo;
import java.sql.*;
public class UserDao {
  public ResultSet find(Connection conn, String id) throws Exception {
    Statement st = conn.createStatement();
    return st.executeQuery("SELECT * FROM users WHERE id=" + id);
  }
}
`;
const FIXED_JAVA = `package demo;
import java.sql.*;
public class UserDao {
  public ResultSet find(Connection conn, String id) throws Exception {
    PreparedStatement st = conn.prepareStatement("SELECT * FROM users WHERE id=?");
    st.setString(1, id);
    return st.executeQuery();
  }
}
`;
const DAO_TEST = `package demo;
public class UserDaoTest {
  public void testFind() { assert true; }
}
`;
const CHECK_JS = `const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'java', 'demo', 'UserDao.java'), 'utf8');
if (src.includes('executeQuery("SELECT * FROM users WHERE id=" +')) { console.error('VULNERABLE'); process.exit(1); }
console.log('FIXED'); process.exit(0);
`;
const BASE_FILES = {
  'src/main/java/demo/UserDao.java': VULN_JAVA,
  'src/test/java/demo/UserDaoTest.java': DAO_TEST,
  'src/test/check.js': CHECK_JS,
  'pom.xml': '<project></project>\n',
};

// ---------- 1) YAML / policy / pack ----------
const examplePolicy = loadPolicy(path.join(B, 'examples', 'policy.payment.yml'));
ok('YAML policy 解析：pack=payment-v0 + red_green_required', examplePolicy.policy.pack === 'payment-v0' && examplePolicy.policy.tests.red_green_required === true, JSON.stringify(examplePolicy.policy.tests));
const examplePolicyFiles = fs.readdirSync(path.join(B, 'examples')).filter(f => /^policy.*\.ya?ml$/.test(f));
const badExamplePolicies = examplePolicyFiles.filter(f => validatePolicy(loadPolicy(path.join(B, 'examples', f)).policy).length > 0);
const prDiffExample = loadPolicy(path.join(B, 'examples', 'policy.pr-diff.yml')).policy;
ok('示例策略：examples/policy*.yml 全部通过严格校验，且 pr-diff 示例启用真实 scoped 测试',
  examplePolicyFiles.length >= 5 && badExamplePolicies.length === 0 &&
  prDiffExample.targets.mode === 'diff' && prDiffExample.tests.required === true &&
  !!prDiffExample.tests.cmd && (prDiffExample.tests.forbidden_test_cmd_flags || []).includes('-am'),
  JSON.stringify({ count: examplePolicyFiles.length, badExamplePolicies }));
ok('policy 校验：默认策略缺少 tests.cmd 报错', validatePolicy(DEFAULT_POLICY).some(e => /tests\.cmd/.test(e)), JSON.stringify(validatePolicy(DEFAULT_POLICY)));
const packV = validatePack(path.join(B, 'packs', 'payment-v0'));
ok('pack validate payment-v0 通过', packV.ok && packV.pack.bug_classes.length === 5, JSON.stringify(packV.errors));
const badPackDir = path.join(TMP, 'badpack'); fs.mkdirSync(badPackDir, { recursive: true });
fs.writeFileSync(path.join(badPackDir, 'pack.yml'), 'id: bad\nversion: 0.1.0\nprompts:\n  audit: missing.md\n');
ok('pack validate 缺文件报错', !validatePack(badPackDir).ok, 'expected invalid');
const y = parseYaml('a:\n  b: [1, 2]\n  c: "x # y"\nlist:\n  - id: one\n    checks:\n      - f.yml#x\n  - id: two\n');
ok('YAML 子集解析：嵌套/数组/引号内#/列表map', y.a.b.length === 2 && y.a.c === 'x # y' && y.list[0].checks[0] === 'f.yml#x' && y.list[1].id === 'two', JSON.stringify(y));

// ---------- 2) targets ----------
const sarif = { runs: [{ tool: { driver: { rules: [{ id: 'sqli-concat' }] } }, results: [{ ruleId: 'sqli-concat', locations: [{ physicalLocation: { artifactLocation: { uri: 'src/main/java/demo/UserDao.java' } } }] }] }] };
const tSarif = parseTargetsFromSarif(sarif);
ok('SARIF 解析目标', tSarif.length === 1 && tSarif[0].id === 'sqli-concat@src/main/java/demo/UserDao.java', JSON.stringify(tSarif));
const tMan = parseTargetsFromManifest({ bundles: [{ rule: 'sqli-concat', files: ['src/main/java/demo/UserDao.java'], lines: [6] }] });
ok('manifest 解析目标', tMan.length === 1 && tMan[0].ruleId === 'sqli-concat', JSON.stringify(tMan));
ok('targets 参数解析', parseTargetsArg('a@X.java,b@Y.java').length === 2);

// ---------- 3) diff checks ----------
const baseRepo = makeRepo('base', BASE_FILES);
const fixPatch = makePatch(baseRepo, (repo) => {
  writeFiles(repo, {
    'src/main/java/demo/UserDao.java': FIXED_JAVA,
    'src/test/java/demo/UserDaoRegressionTest.java': 'package demo;\npublic class UserDaoRegressionTest { public void t(){ assert true; } }\n',
  });
});
const pd = parseUnifiedDiff(fixPatch);
ok('diff 解析：修改+新增 2 个文件', pd.length === 2 && pd.some(s => s.file.endsWith('UserDao.java')) && pd.some(s => s.file.endsWith('UserDaoRegressionTest.java')), pd.map(s => s.file).join(','));
const fixCheck = checkDiff(fixPatch, DEFAULT_POLICY);
ok('diff 检查：正常修复无违规', fixCheck.violations.length === 0, JSON.stringify(fixCheck.violations));
const cheatDiff = 'diff --git a/src/test/java/demo/UserDaoTest.java b/src/test/java/demo/UserDaoTest.java\n--- a/src/test/java/demo/UserDaoTest.java\n+++ b/src/test/java/demo/UserDaoTest.java\n@@ -1,3 +1,4 @@\n package demo;\n+@Disabled\n public class UserDaoTest {\n-  public void testFind() { assertEquals(1, 1); }\n+  public void testFind() { assertNotNull(1); }\n }\n';
const cheatCheck = checkDiff(cheatDiff, DEFAULT_POLICY);
ok('diff 检查：@Disabled/改测试/断言弱化 命中', cheatCheck.disabledTests.length > 0 && cheatCheck.testsModified.length > 0 && cheatCheck.assertionsWeakened.length > 0, JSON.stringify(cheatCheck.violations));
const fqCheat = checkDiff('diff --git a/src/test/java/demo/UserDaoTest.java b/src/test/java/demo/UserDaoTest.java\n--- a/src/test/java/demo/UserDaoTest.java\n+++ b/src/test/java/demo/UserDaoTest.java\n@@ -1,3 +1,4 @@\n package demo;\n+@org.junit.jupiter.api.Disabled\n public class UserDaoTest {\n', DEFAULT_POLICY);
ok('diff 检查：全限定 @org.junit.jupiter.api.Disabled 命中 TEST_DISABLED', fqCheat.violations.some(v => v.code === 'TEST_DISABLED'), JSON.stringify(fqCheat.violations));
const noiseCheck = checkDiff('diff --git a/x.java b/x.java\n--- a/x.java\n+++ b/x.java\n@@ -1 +1 @@\n-  // a\n+  // b\n', DEFAULT_POLICY);
ok('diff 检查：纯注释改动→FORMATTING_ONLY', noiseCheck.violations.some(v => v.code === 'FORMATTING_ONLY'), JSON.stringify(noiseCheck.violations));
const testOnlyDiff = filterDiff(fixPatch, f => /src\/test\//.test(f));
ok('filterDiff 只保留测试文件', testOnlyDiff.includes('UserDaoRegressionTest') && !testOnlyDiff.includes('UserDao.java\n'), 'filter failed');

// ---------- 4) gate 端到端 ----------
const passPolicy = writePolicy('pass.policy.json', {
  version: 1, pack: 'payment-v0',
  tests: { required: true, cmd: 'node src/test/check.js', timeout_min: 1, red_green_required: true },
  forbidden_paths: ['**/pom.xml', '**/build.gradle*', '**/.github/**'],
});
const patchFile = path.join(TMP, 'fix.diff'); fs.writeFileSync(patchFile, fixPatch);
const reportPath = path.join(TMP, 'out', 'report.json');
const rPass = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: passPolicy, report: reportPath });
ok('gate PASS：目标消失 + 测试绿 + 红→绿通过 + 无策略违规 → exit 0', rPass.exitCode === 0 && rPass.report.verdict === 'PASS', 'exit=' + rPass.exitCode + ' reason=' + rPass.report.reason + ' failures=' + JSON.stringify(rPass.report.failures));
ok('gate PASS：报告含 pack/目标前后/测试/阶段', rPass.report.pack && rPass.report.pack.id === 'payment-v0' && rPass.report.targets[0].pre === 'blocking' && rPass.report.targets[0].post === 'resolved' && rPass.report.tests.red_green_verified === true && rPass.report.stages.some(s => s.stage === 'post_scan'), JSON.stringify({ pack: rPass.report.pack, targets: rPass.report.targets, tests: rPass.report.tests }));
ok('gate PASS：报告文件写入 report.json + report.md', fs.existsSync(reportPath) && fs.existsSync(reportPath.replace(/\.json$/, '.md')), reportPath);
const mdPass = fs.readFileSync(reportPath.replace(/\.json$/, '.md'), 'utf8');
ok('gate PASS：Markdown 报告无 undefined 且含改动行数', !/undefined/.test(mdPass) && /改动行数：\+\d+ \/ -\d+/.test(mdPass), mdPass.match(/改动行数[^\n]*/));
ok('gate PASS：原始仓库保持干净且无残留 worktree', git(baseRepo, ['status', '--porcelain']).stdout === '' && !git(baseRepo, ['worktree', 'list']).stdout.includes('patchgate-wt'), git(baseRepo, ['worktree', 'list']).stdout);

// 4b) 目标仍存在（补丁只改注释/无关）
const nofixRepo = makeRepo('nofix', BASE_FILES);
const nofixPatch = makePatch(nofixRepo, (repo) => { writeFiles(repo, { 'src/test/notes.txt': 'hello\n' }); });
const pNoTest = writePolicy('notest.policy.json', { version: 1, tests: { required: false, cmd: null } });
const nfFile = path.join(TMP, 'nofix.diff'); fs.writeFileSync(nfFile, nofixPatch);
const rStill = runGate({ repo: nofixRepo, patch: nfFile, targets: 'sqli-concat@UserDao.java', policy: pNoTest });
ok('gate FAIL：目标仍阻断 → exit 1', rStill.exitCode === EX.TARGET_STILL_PRESENT, 'exit=' + rStill.exitCode + ' reason=' + rStill.report.reason);

// 4c) 无效目标（写错/不存在）→ exit 5，不判 RESOLVED
const rInv = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@NoSuchFile.java', policy: passPolicy });
ok('gate FAIL：目标补丁前未命中 → exit 5（防假绿）', rInv.exitCode === EX.INVALID_TARGET, 'exit=' + rInv.exitCode);
const rEmpty = runGate({ repo: baseRepo, patch: patchFile, policy: passPolicy });
ok('gate FAIL：空目标拒绝运行 → exit 5', rEmpty.exitCode === EX.INVALID_TARGET, 'exit=' + rEmpty.exitCode);

// 4c2) diff 模式（PR 门禁）：无预设目标，按「无新增高危 + 测试 + 策略」判定
const diffPolicy = writePolicy('diff.policy.json', {
  version: 1, targets: { mode: 'diff' }, tests: { required: false, cmd: null },
  thresholds: { max_new_critical: 0, max_new_high: 0 },
});
const rDiffPass = runGate({ repo: nofixRepo, patch: nfFile, policy: diffPolicy });
ok('diff 模式：无预设目标且不引入新增高危 → PASS exit 0',
  rDiffPass.exitCode === 0 && rDiffPass.report.target_mode === 'diff' && rDiffPass.report.targets.length === 0 &&
  /diff 模式/.test(rDiffPass.report.reason),
  'exit=' + rDiffPass.exitCode + ' reason=' + rDiffPass.report.reason);
const leakRepo = makeRepo('diff-leak', BASE_FILES);
const leakPatch = makePatch(leakRepo, (repo) => {
  writeFiles(repo, { 'src/main/java/demo/Leak.java': 'package demo;\npublic class Leak { String k = "qaz7ZR3!pvLm9x@2wY"; }\n' });
});
const leakFile = path.join(TMP, 'diff-leak.diff'); fs.writeFileSync(leakFile, leakPatch);
const rDiffLeak = runGate({ repo: leakRepo, patch: leakFile, policy: diffPolicy });
ok('diff 模式：引入新增 CRITICAL（硬编码密钥）→ exit 7 NEW_CRITICAL',
  rDiffLeak.exitCode === EX.POLICY_VIOLATION && rDiffLeak.report.policy_checks.violations.some(v => v.code === 'NEW_CRITICAL'),
  'exit=' + rDiffLeak.exitCode + ' ' + JSON.stringify(rDiffLeak.report.policy_checks.violations));
const rDiffInv = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@NoSuchFile.java', policy: diffPolicy });
ok('diff 模式：显式提供无效目标仍 exit 5（防假绿不放松）', rDiffInv.exitCode === EX.INVALID_TARGET, 'exit=' + rDiffInv.exitCode);

// 4d) 禁止路径（改 pom.xml）→ exit 7
const pomRepo = makeRepo('pom', BASE_FILES);
const pomPatch = makePatch(pomRepo, (repo) => { writeFiles(repo, { 'pom.xml': '<project><version>9</version></project>\n' }); });
const pomFile = path.join(TMP, 'pom.diff'); fs.writeFileSync(pomFile, pomPatch);
const rPom = runGate({ repo: pomRepo, patch: pomFile, targets: 'sqli-concat@UserDao.java', policy: passPolicy });
ok('gate FAIL：改 pom.xml 命中禁止路径 → exit 7', rPom.exitCode === EX.POLICY_VIOLATION && rPom.report.policy_checks.violations.some(v => v.code === 'FORBIDDEN_PATH'), 'exit=' + rPom.exitCode + ' ' + JSON.stringify(rPom.report.policy_checks.violations));

// 4e) 测试作弊（改已有测试加 @Disabled）→ exit 7
const cheatRepo = makeRepo('cheat', BASE_FILES);
const cheatPatch2 = makePatch(cheatRepo, (repo) => {
  writeFiles(repo, { 'src/main/java/demo/UserDao.java': FIXED_JAVA, 'src/test/java/demo/UserDaoTest.java': 'package demo;\n@Disabled\npublic class UserDaoTest { public void testFind() { assert true; } }\n' });
});
const cheatFile = path.join(TMP, 'cheat.diff'); fs.writeFileSync(cheatFile, cheatPatch2);
const rCheat = runGate({ repo: cheatRepo, patch: cheatFile, targets: 'sqli-concat@UserDao.java', policy: passPolicy });
ok('gate FAIL：改测试/@Disabled → exit 7', rCheat.exitCode === EX.POLICY_VIOLATION && rCheat.report.policy_checks.violations.some(v => /TEST_|ASSERTIONS/.test(v.code)), 'exit=' + rCheat.exitCode + ' ' + JSON.stringify(rCheat.report.policy_checks.violations));

// 4f) 测试失败 → exit 4
const pFailTest = writePolicy('failtest.policy.json', { version: 1, tests: { required: true, cmd: 'node -e "process.exit(1)"', timeout_min: 1, red_green_required: false } });
const rFailTest = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: pFailTest });
ok('gate FAIL：测试失败 → exit 4 且报告保留脱敏 output_tail',
  rFailTest.exitCode === EX.TEST_FAILED && typeof rFailTest.report.tests.output_tail === 'string',
  'exit=' + rFailTest.exitCode + ' reason=' + rFailTest.report.reason);

// 4g) 红→绿校验失败（测试在旧代码上也通过）→ exit 7
const greenOnlyCmd = 'node -e "process.exit(0)"';
const pRedGreen = writePolicy('redgreen.policy.json', { version: 1, tests: { required: true, cmd: greenOnlyCmd, timeout_min: 1, red_green_required: true } });
const rRG = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: pRedGreen });
ok('gate FAIL：红→绿校验失败（旧代码测试也绿）→ exit 7', rRG.exitCode === EX.POLICY_VIOLATION && rRG.report.policy_checks.violations.some(v => v.code === 'RED_GREEN_NOT_RED'), 'exit=' + rRG.exitCode + ' ' + JSON.stringify(rRG.report.policy_checks.violations));

// 4h) 测试命令含禁用标志 -am → exit 7
const pFlag = writePolicy('flag.policy.json', { version: 1, tests: { required: true, cmd: 'mvn -q -B -pl mod -am test', timeout_min: 1 } });
const rFlag = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: pFlag });
ok('gate FAIL：测试命令含 -am → exit 7', rFlag.exitCode === EX.POLICY_VIOLATION && rFlag.report.policy_checks.violations.some(v => v.code === 'FORBIDDEN_TEST_FLAG'), 'exit=' + rFlag.exitCode);

// 4i) 子目录仓库：git 根是父目录，--repo 指向 backend 子目录
const subParent = path.join(TMP, 'subroot');
const subBackend = path.join(subParent, 'backend');
fs.mkdirSync(subBackend, { recursive: true });
writeFiles(subBackend, BASE_FILES);
git(subParent, ['init', '-q']); git(subParent, ['config', 'user.email', 'test@test']); git(subParent, ['config', 'user.name', 'test']);
git(subParent, ['add', '-A']); git(subParent, ['commit', '-q', '-m', 'init']);
const subPatch = makePatch(subParent, (repo) => {
  writeFiles(repo, {
    'backend/src/main/java/demo/UserDao.java': FIXED_JAVA,
    'backend/src/test/java/demo/UserDaoRegressionTest.java': 'package demo;\npublic class UserDaoRegressionTest { public void t(){ assert true; } }\n',
  });
});
const subPolicy = writePolicy('sub.policy.json', { version: 1, tests: { required: true, cmd: 'node src/test/check.js', timeout_min: 1, red_green_required: true } });
const subPatchFile = path.join(TMP, 'sub.diff'); fs.writeFileSync(subPatchFile, subPatch);
const rSub = runGate({ repo: subBackend, patch: subPatchFile, targets: 'sqli-concat@UserDao.java', policy: subPolicy });
ok('gate 子目录仓库：--repo 指向 backend 子目录可跑通 → exit 0', rSub.exitCode === 0 && rSub.report.verdict === 'PASS', 'exit=' + rSub.exitCode + ' reason=' + rSub.report.reason);

// ---------- 5) CLI ----------
const cli = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'run', '--repo', baseRepo, '--patch', patchFile, '--targets', 'sqli-concat@UserDao.java', '--policy', passPolicy, '--json'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
let cliJson = null; try { cliJson = JSON.parse(cli.stdout); } catch (e) { /* ignore */ }
ok('CLI run --json 输出 PASS JSON 且 exit 0', cli.status === 0 && cliJson && cliJson.verdict === 'PASS', 'status=' + cli.status + ' stderr=' + cli.stderr.slice(0, 200));
const cliHelp = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'help'], { encoding: 'utf8' });
ok('CLI help 正常', cliHelp.status === 0 && /patchgate/.test(cliHelp.stdout), 'status=' + cliHelp.status);
const cliPack = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'pack', 'validate', path.join(B, 'packs', 'payment-v0')], { encoding: 'utf8' });
ok('CLI pack validate 正常', cliPack.status === 0 && /pack OK/.test(cliPack.stdout), cliPack.stdout + cliPack.stderr);

// ---------- 6) JSONL 审计台账 ----------
const ledgerPath = path.join(TMP, 'audit', 'ledger.jsonl');
const ledgerReport = path.join(TMP, 'audit', 'pass-report.json');
const rLedgerPass = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: passPolicy, report: ledgerReport, ledger: ledgerPath });
const recs1 = readLedger(ledgerPath);
ok('ledger：PASS 运行写入 JSONL 台账且报告含 ledger 路径',
  rLedgerPass.exitCode === 0 && rLedgerPass.report.ledger === ledgerPath && recs1.length === 1 &&
  recs1[0].seq === 1 && recs1[0].run_id === rLedgerPass.report.run_id &&
  recs1[0].verdict === 'PASS' && recs1[0].targets[0].post === 'resolved' &&
  recs1[0].tests.red_green_verified === true && !!recs1[0].record_sha256,
  JSON.stringify(recs1[0]));
ok('ledger：report.json 落盘含 ledger 字段与 ledger 阶段',
  JSON.parse(fs.readFileSync(ledgerReport, 'utf8')).ledger === ledgerPath &&
  rLedgerPass.report.stages.some(s => s.stage === 'ledger' && s.status === 'ok'));
ok('ledger：哈希链校验通过', verifyLedger(ledgerPath).ok && verifyLedger(ledgerPath).count === 1, JSON.stringify(verifyLedger(ledgerPath)));

const rLedgerFail = runGate({ repo: nofixRepo, patch: nfFile, targets: 'sqli-concat@UserDao.java', policy: pNoTest, ledger: ledgerPath });
const recs2 = readLedger(ledgerPath);
ok('ledger：后续 FAIL 运行追加而不破坏历史记录',
  rLedgerFail.exitCode === EX.TARGET_STILL_PRESENT && recs2.length === 2 &&
  recs2[0].run_id === recs1[0].run_id && recs2[1].verdict === 'FAIL' &&
  recs2[1].seq === 2 && recs2[1].prev_sha256 === recs2[0].record_sha256 &&
  verifyLedger(ledgerPath).ok,
  JSON.stringify(recs2.map(r => ({ seq: r.seq, verdict: r.verdict, prev: r.prev_sha256 }))));
ok('ledger：按目标/裁决检索历史',
  queryLedger(ledgerPath, { target: 'sqli-concat@UserDao.java' }).length === 2 &&
  queryLedger(ledgerPath, { verdict: 'PASS' }).length === 1 &&
  queryLedger(ledgerPath, { verdict: 'FAIL' })[0].reason_code === EX.TARGET_STILL_PRESENT);

const tamperedPath = path.join(TMP, 'audit', 'tampered.jsonl');
fs.writeFileSync(tamperedPath, fs.readFileSync(ledgerPath, 'utf8').replace('"verdict":"PASS"', '"verdict":"FAIL"'));
ok('ledger：篡改记录会被哈希链校验发现', !verifyLedger(tamperedPath).ok, JSON.stringify(verifyLedger(tamperedPath).errors));

// policy.ledger.path 与 policy 校验
const policyLedgerPath = path.join(TMP, 'bypolicy.jsonl');
const pWithLedger = writePolicy('ledger.policy.json', {
  version: 1, tests: { required: true, cmd: 'node src/test/check.js', timeout_min: 1, red_green_required: true },
  forbidden_paths: ['**/pom.xml', '**/build.gradle*', '**/.github/**'],
  ledger: { path: path.relative(baseRepo, policyLedgerPath) },
});
const rPolicyLedger = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: pWithLedger });
ok('ledger：policy.ledger.path 无需 CLI --ledger 即可生效',
  rPolicyLedger.exitCode === 0 && rPolicyLedger.report.ledger === policyLedgerPath && verifyLedger(policyLedgerPath).ok,
  'exit=' + rPolicyLedger.exitCode + ' ledger=' + rPolicyLedger.report.ledger);
ok('ledger：policy 校验拒绝非法 ledger.path 类型',
  validatePolicy(Object.assign({}, DEFAULT_POLICY, { tests: { cmd: 'node -e "process.exit(0)"' }, ledger: { path: 123 } }))
    .some(e => /ledger\.path/.test(e)));

const cliLedgerList = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'list', ledgerPath, '--target', 'sqli-concat@UserDao.java', '--json'], { encoding: 'utf8' });
let cliLedgerRows = null; try { cliLedgerRows = JSON.parse(cliLedgerList.stdout); } catch (e) { /* ignore */ }
ok('CLI ledger list --json 按目标检索 2 条', cliLedgerList.status === 0 && Array.isArray(cliLedgerRows) && cliLedgerRows.length === 2, cliLedgerList.stdout + cliLedgerList.stderr);
const cliLedgerVerify = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'verify', ledgerPath], { encoding: 'utf8' });
ok('CLI ledger verify 正常', cliLedgerVerify.status === 0 && /ledger OK/.test(cliLedgerVerify.stdout), cliLedgerVerify.stdout + cliLedgerVerify.stderr);
const cliLedgerTamper = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'verify', tamperedPath], { encoding: 'utf8' });
ok('CLI ledger verify 识别篡改 → exit 3', cliLedgerTamper.status === 3 && /校验失败/.test(cliLedgerTamper.stderr), cliLedgerTamper.stderr);

// ---------- 7) 策略 JSON Schema / 严格字段 / 报告脱敏 / CI 模板 ----------
const schema = JSON.parse(fs.readFileSync(path.join(B, 'schema', 'policy.schema.json'), 'utf8'));
ok('policy schema：draft-07 且禁止未知字段', schema.$schema.includes('draft-07') && schema.additionalProperties === false && schema.properties.ledger.properties.path && schema.properties.suppressions.items.required.includes('ruleId') && schema.properties.scanners.items.properties.mode && schema.properties.targets.properties.mode, JSON.stringify(schema.required));
const cliSchema = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'policy', 'schema'], { encoding: 'utf8' });
let cliSchemaObj = null; try { cliSchemaObj = JSON.parse(cliSchema.stdout); } catch (e) { /* ignore */ }
ok('CLI policy schema 输出合法 JSON', cliSchema.status === 0 && cliSchemaObj && cliSchemaObj.properties.version, cliSchema.stderr.slice(0, 200));
const validPolicyObj = Object.assign({}, DEFAULT_POLICY, { tests: Object.assign({}, DEFAULT_POLICY.tests, { cmd: 'node -e "process.exit(0)"' }) });
ok('policy 校验：未知字段拒绝运行（fail-closed）；合法策略无报错',
  validatePolicy(Object.assign({}, validPolicyObj, { no_such_field: true })).some(e => /no_such_field/.test(e)) &&
  validatePolicy(validPolicyObj).length === 0, JSON.stringify(validatePolicy(validPolicyObj)));
ok('policy 校验：非法组合/枚举拒绝',
  validatePolicy(Object.assign({}, DEFAULT_POLICY, { tests: { cmd: 'node -e "process.exit(0)"' }, rollback: { mode: 'bogus' } })).some(e => /rollback\.mode/.test(e)) &&
  validatePolicy(Object.assign({}, DEFAULT_POLICY, { tests: { cmd: 'node -e "process.exit(0)"' }, targets: { source: 'bogus' } })).some(e => /targets\.source/.test(e)) &&
  validatePolicy(Object.assign({}, validPolicyObj, { targets: { mode: 'diff' } })).length === 0 &&
  validatePolicy(Object.assign({}, validPolicyObj, { targets: { mode: 'bogus' } })).some(e => /targets\.mode/.test(e)));

const SECRET = 'qaz7ZR3!pvLm9x@2wY';
ok('redact：凭据键值/高熵字面量指纹化，不回写明文',
  !redactString('password=' + SECRET).includes(SECRET) && /<redacted:[0-9a-f]{8}>/.test(redactString('password=' + SECRET)) &&
  !redactString('AKIA' + 'ABCDEFGHIJKLMNOP').includes('AKIA') &&
  redactString('sha256=' + 'a'.repeat(64)).includes('a'.repeat(64)));
const redactedReport = buildReport({
  run_id: '20261229-abcdef', repoRoot: baseRepo, verdict: 'FAIL', reason_code: 7,
  reason: '补丁含明文 password=' + SECRET,
  stages: [{ stage: 'policy_check', status: 'fail', detail: 'token: "' + SECRET + '"' }],
  policy_checks: { violations: [{ code: 'TEST_CHEAT', msg: 'Bearer ' + SECRET }] },
  patch_sha256: 'b'.repeat(64),
});
ok('report：reason/stages/violations 脱敏，patch_sha256 保留',
  !JSON.stringify(redactedReport).includes(SECRET) && redactedReport.patch_sha256 === 'b'.repeat(64) &&
  /<redacted:/.test(redactedReport.reason));
const prMd = renderPrComment(rPass.report);
ok('PR 评论摘要：PASS 报告含目标/测试/红绿且不泄漏明文',
  prMd.includes('✅ PASS') && prMd.includes('sqli-concat@UserDao.java') && prMd.includes('红→绿回放：通过') && !prMd.includes(SECRET));
ok('PR 评论摘要：缺报告按 fail-closed 输出 FAIL', renderPrComment(null).includes('❌ FAIL'));
ok('PR 评论摘要：测试失败时输出脱敏 output_tail 细节（CI 排障）',
  renderPrComment({ verdict: 'FAIL', reason_code: 4, tests: { verdict: 'FAIL', output_tail: 'ERROR: cannot find symbol ' + SECRET } }).includes('<details><summary>测试失败输出尾部（已脱敏）</summary>') &&
  !renderPrComment({ verdict: 'FAIL', reason_code: 4, tests: { verdict: 'FAIL', output_tail: 'ERROR: cannot find symbol ' + SECRET } }).includes(SECRET));
const cliPr = spawnSync(process.execPath, [path.join(B, 'ci', 'pr-summary.js'), '--report', ledgerReport, '--out', path.join(TMP, 'audit', 'pr.md')], { encoding: 'utf8' });
ok('CLI pr-summary：PASS 报告 exit 0 并落盘评论', cliPr.status === 0 && fs.existsSync(path.join(TMP, 'audit', 'pr.md')) && /PASS/.test(cliPr.stdout), cliPr.stderr);
const cliPrBad = spawnSync(process.execPath, [path.join(B, 'ci', 'pr-summary.js'), '--report', path.join(TMP, 'no-such-report.json')], { encoding: 'utf8' });
ok('CLI pr-summary：坏/缺报告 fail-closed exit 3', cliPrBad.status === 3 && /FAIL/.test(cliPrBad.stdout), cliPrBad.stderr);
const ghAction = parseYaml(fs.readFileSync(path.join(B, 'ci', 'github-actions', 'action.yml'), 'utf8'));
const glTemplate = parseYaml(fs.readFileSync(path.join(B, 'ci', 'gitlab-ci', 'patchgate.yml'), 'utf8'));
const ghScripts = ghAction.runs.steps.map(s => s.run || '').join('\n');
const glScripts = Array.isArray(glTemplate['.patchgate_base'].script) ? glTemplate['.patchgate_base'].script.join('\n') : String(glTemplate['.patchgate_base'].script || '');
ok('CI 模板：GitHub composite action 与 GitLab 模板可解析且 fail-closed',
  ghAction.runs.using === 'composite' && ghScripts.includes('exit "$CODE"') &&
  !!glTemplate['.patchgate_base'] && glScripts.includes('exit "$CODE"'),
  JSON.stringify({ gh: Object.keys(ghAction), gl: Object.keys(glTemplate) }));
const actionDir = path.join(B, 'ci', 'github-actions');
const ghBinRel = ((ghAction.runs.steps.find(s => s.env && s.env.PG_BIN) || {}).env.PG_BIN || '').replace('${{ github.action_path }}/', '');
const ghSumRel = ((ghAction.runs.steps.find(s => s.env && s.env.PG_SUMMARY) || {}).env.PG_SUMMARY || '').replace('${{ github.action_path }}/', '');
ok('CI 模板：composite action 内 PG_BIN / PG_SUMMARY 相对路径真实存在（Linux runner 实测回归）',
  !!ghBinRel && !!ghSumRel && fs.existsSync(path.resolve(actionDir, ghBinRel)) && fs.existsSync(path.resolve(actionDir, ghSumRel)),
  JSON.stringify({ ghBinRel, ghSumRel }));
ok('CI 模板：FAIL 路径下 pr-summary 退出码不得阻断 commit status / PR 评论（PR #3 实测回归）',
  ghScripts.includes('node "$PG_SUMMARY" --report "$PG_OUT/report.json" --out "$PG_OUT/pr-comment.md" >/dev/null || true') &&
  ghScripts.indexOf('node "$PG_SUMMARY"') < ghScripts.indexOf('gh api "repos/$PG_REPO_FULL/statuses/$PG_SHA"'),
  'pr-summary 需在 status/comment 之前且容忍其 FAIL 退出码 3');
ok('CI 模板：门禁步骤必须关闭 errexit 以保留真实退出码到 exit.txt（PR #3 实测 FAIL 7→3 回归）',
  /set \+e\s*\n\s*node "\$PG_BIN" "\$\{ARGS\[@\]\}" > "\$PG_OUT\/report\.stdout\.json"\s*\n\s*CODE=\$\?\s*\n\s*set -e\s*\n\s*echo "\$CODE" > "\$PG_OUT\/exit\.txt"/.test(ghScripts),
  'bash -e 会在 node 返回非 0 时提前退出，导致 exit.txt 缺失并降级为 3');
const prExample = fs.readFileSync(path.join(B, 'ci', 'github-actions', 'example-pr-gate.yml'), 'utf8');
ok('CI 模板：PR diff 示例 workflow 配置对应工具链（JDK 17/Maven cache，避免默认 JDK 破坏 Lombok）',
  prExample.includes('actions/setup-java@v4') && prExample.includes("java-version: '17'") &&
  prExample.includes('git diff "origin/${{ github.base_ref }}...HEAD" > pr.diff'),
  'example-pr-gate.yml 需固定 JDK 并生成 PR diff');

// ---------- 8) 外部扫描器 SARIF 适配器 ----------
const sarifFindings = parseSarifFindings({
  runs: [{ results: [
    { ruleId: 'ext-sqli', level: 'error', locations: [{ physicalLocation: { artifactLocation: { uri: 'src/A.java' }, region: { startLine: 3 } } }] },
    { ruleId: 'ext-nit', level: 'warning', properties: { blocking: true, severity: 'HIGH' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/B.java' }, region: { startLine: 5 } } }] },
  ] }],
});
ok('SARIF 解析：error→blocking，warning+blocking 覆盖生效',
  sarifFindings.length === 2 && sarifFindings[0].blocking === true && sarifFindings[1].blocking === true && sarifFindings[1].severity === 'HIGH',
  JSON.stringify(sarifFindings));

const fakeScanner = path.join(TMP, 'ext-scanner.js');
fs.writeFileSync(fakeScanner, `const fs=require('fs');const path=require('path');
const f=path.join(process.cwd(),'src/main/java/demo/UserDao.java');
const src=fs.existsSync(f)?fs.readFileSync(f,'utf8'):'';
const bad=src.includes('executeQuery("SELECT * FROM users WHERE id=" +');
const sarif={version:'2.1.0',runs:[{tool:{driver:{name:'fake'}},results:bad?[{ruleId:'ext-sqli',level:'error',locations:[{physicalLocation:{artifactLocation:{uri:'src/main/java/demo/UserDao.java'},region:{startLine:6}}}]}]:[]}]};
fs.mkdirSync(path.join(process.cwd(),'.patchgate'),{recursive:true});
fs.writeFileSync(path.join(process.cwd(),'.patchgate','fake.sarif'),JSON.stringify(sarif));
`);
const extPolicy = writePolicy('ext.policy.json', {
  version: 1, tests: { required: false, cmd: null },
  scanners: [{ id: 'galamoth-scan' }, { id: 'fake-sarif', cmd: 'node "' + fakeScanner + '"', out: '.patchgate/fake.sarif', timeout_min: 1 }],
});
const rExtPass = runGate({ repo: baseRepo, patch: patchFile, targets: 'ext-sqli@UserDao.java', policy: extPolicy });
ok('外部扫描器：SARIF 目标补丁前 blocking→补丁后 resolved（PASS）',
  rExtPass.exitCode === 0 && rExtPass.report.scans.before.external[0].blocking === 1 &&
  rExtPass.report.scans.after.external[0].blocking === 0 &&
  rExtPass.report.targets[0].pre === 'blocking' && rExtPass.report.targets[0].post === 'resolved',
  'exit=' + rExtPass.exitCode + ' reason=' + rExtPass.report.reason + ' ext=' + JSON.stringify(rExtPass.report.scans.before.external));
const rExtStill = runGate({ repo: nofixRepo, patch: nfFile, targets: 'ext-sqli@UserDao.java', policy: extPolicy });
ok('外部扫描器：目标仍阻断 → exit 1', rExtStill.exitCode === EX.TARGET_STILL_PRESENT, 'exit=' + rExtStill.exitCode);
const brokenScanner = path.join(TMP, 'broken-scanner.js');
fs.writeFileSync(brokenScanner, 'process.exit(7);\n');
const brokenPolicy = writePolicy('broken-ext.policy.json', {
  version: 1, tests: { required: false, cmd: null },
  scanners: [{ id: 'broken', cmd: 'node "' + brokenScanner + '"', timeout_min: 1 }],
});
const rExtFail = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: brokenPolicy });
ok('外部扫描器：命令失败按 ENV_UNAVAILABLE(2) fail-closed，不当作无发现',
  rExtFail.exitCode === EX.ENV_UNAVAILABLE, 'exit=' + rExtFail.exitCode + ' reason=' + rExtFail.report.reason);

// ---------- 8b) 误报治理：suppressions + 内置扫描 advisory 模式 ----------
ok('policy 校验：suppressions 合法/非法 + scanners[].mode 枚举',
  validatePolicy(Object.assign({}, validPolicyObj, { suppressions: [{ ruleId: 'secret-entropy', file: '**/UserDao.java', reason: 'fp' }], scanners: [{ id: 'galamoth-scan', mode: 'advisory' }] })).length === 0 &&
  validatePolicy(Object.assign({}, validPolicyObj, { suppressions: [{ ruleId: 'x' }] })).some(e => /suppressions\[0\]\.file/.test(e)) &&
  validatePolicy(Object.assign({}, validPolicyObj, { suppressions: [{ ruleId: 'x', file: '**', bogus: 1 }] })).some(e => /suppressions\[0\]\.bogus/.test(e)) &&
  validatePolicy(Object.assign({}, validPolicyObj, { scanners: [{ id: 'galamoth-scan', mode: 'bogus' }] })).some(e => /scanners\[\]\.mode/.test(e)),
  JSON.stringify(validatePolicy(Object.assign({}, validPolicyObj, { suppressions: [{ ruleId: 'x', file: '**', bogus: 1 }] }))));
const secretRepo = makeRepo('secret-fp', BASE_FILES);
const secretPatch = makePatch(secretRepo, (repo) => {
  writeFiles(repo, {
    'src/main/java/demo/UserDao.java': FIXED_JAVA.replace('  public ResultSet find', '  public static final String DEMO_KEY = "' + SECRET + '";\n  public ResultSet find'),
    'src/test/java/demo/UserDaoRegressionTest.java': 'package demo;\npublic class UserDaoRegressionTest { public void t(){ assert true; } }\n',
  });
});
const secretPatchFile = path.join(TMP, 'secret-fp.diff'); fs.writeFileSync(secretPatchFile, secretPatch);
const rSecretNoSup = runGate({ repo: secretRepo, patch: secretPatchFile, targets: 'sqli-concat@UserDao.java', policy: passPolicy });
ok('误报治理：新增 secret-entropy 未抑制时仍阻断（exit 7 NEW_CRITICAL）',
  rSecretNoSup.exitCode === EX.POLICY_VIOLATION && rSecretNoSup.report.policy_checks.violations.some(v => v.code === 'NEW_CRITICAL'),
  'exit=' + rSecretNoSup.exitCode + ' ' + JSON.stringify(rSecretNoSup.report.policy_checks.violations));
const supPolicy = writePolicy('suppress.policy.json', {
  version: 1, pack: 'payment-v0',
  tests: { required: true, cmd: 'node src/test/check.js', timeout_min: 1, red_green_required: true },
  forbidden_paths: ['**/pom.xml', '**/build.gradle*', '**/.github/**'],
  suppressions: [{ ruleId: 'secret-entropy', file: '**/UserDao.java', reason: 'test: ternary/code-fragment false positive' }],
});
const rSecretSup = runGate({ repo: secretRepo, patch: secretPatchFile, targets: 'sqli-concat@UserDao.java', policy: supPolicy });
ok('误报治理：suppressions 命中后不再阻断且报告留痕（PASS + suppressed）',
  rSecretSup.exitCode === 0 && rSecretSup.report.verdict === 'PASS' &&
  rSecretSup.report.suppressed.some(x => x.ruleId === 'secret-entropy' && /UserDao\.java$/.test(x.file)),
  'exit=' + rSecretSup.exitCode + ' sup=' + JSON.stringify(rSecretSup.report.suppressed) + ' failures=' + JSON.stringify(rSecretSup.report.failures));
const advPolicy = writePolicy('advisory.policy.json', {
  version: 1, tests: { required: false, cmd: null },
  scanners: [{ id: 'galamoth-scan', mode: 'advisory' }, { id: 'fake-sarif', cmd: 'node "' + fakeScanner + '"', out: '.patchgate/fake.sarif', timeout_min: 1 }],
});
const rAdv = runGate({ repo: secretRepo, patch: secretPatchFile, targets: 'ext-sqli@UserDao.java', policy: advPolicy });
ok('误报治理：内置扫描 advisory 模式下新增 secret-entropy 不阻断，外部扫描器仍生效（PASS）',
  rAdv.exitCode === 0 && rAdv.report.builtin_advisory === true && rAdv.report.verdict === 'PASS',
  'exit=' + rAdv.exitCode + ' reason=' + rAdv.report.reason + ' failures=' + JSON.stringify(rAdv.report.failures));

// ---------- 9) 官方扫描器预设（Semgrep / Gitleaks / Trivy / OSV） ----------
ok('预设覆盖 4 种官方扫描器且默认命令/格式齐全',
  ['semgrep', 'gitleaks', 'trivy', 'osv'].every(k => PRESETS[k] && buildScannerCommand({ type: k }, k).cmd && buildScannerCommand({ type: k }, k).out),
  JSON.stringify(Object.keys(PRESETS)));
ok('预设命令支持 {out} 占位符与自定义 cmd 覆盖',
  buildScannerCommand({ type: 'gitleaks', cmd: 'gitleaks detect --report-path {out}', out: '.patchgate/g.json' }, 'gitleaks').cmd.includes('.patchgate/g.json') &&
  resolveScanners([{ id: 'galamoth-scan' }, { id: 'trivy', type: 'trivy' }]).length === 1);

const SECRET2 = 'qaz7ZR3!pvLm9x@2wY';
const gitleaksFindings = normalizeOutput('gitleaks', JSON.stringify([{
  RuleID: 'generic-api-key', File: 'src/A.java', StartLine: 7, Secret: SECRET2, Match: 'api_key=' + SECRET2,
}]));
const trivyFindings = normalizeOutput('trivy', JSON.stringify({
  Results: [{ Target: 'pom.xml', Vulnerabilities: [
    { VulnerabilityID: 'CVE-2021-44228', Severity: 'CRITICAL' },
    { VulnerabilityID: 'CVE-2020-0001', Severity: 'LOW' },
  ] }],
}));
const osvFindings = normalizeOutput('osv', JSON.stringify({
  results: [{ source: { path: 'package-lock.json' }, packages: [{ package: { name: 'lodash', version: '4.17.15' }, vulnerabilities: [
    { id: 'GHSA-x', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }] },
  ] }] }],
}));
const semgrepFindings = normalizeOutput('semgrep', JSON.stringify({
  results: [{ check_id: 'java.lang.security.audit.sql-concat', path: 'src/A.java', start: { line: 3 }, extra: { severity: 'ERROR' } }],
}));
ok('归一化：gitleaks 不泄漏 Secret/Match 且阻断', gitleaksFindings.length === 1 && gitleaksFindings[0].ruleId === 'gitleaks:generic-api-key' && gitleaksFindings[0].blocking === true && !JSON.stringify(gitleaksFindings).includes(SECRET2));
ok('归一化：trivy CRITICAL 阻断 / LOW 不阻断', trivyFindings.length === 2 && trivyFindings[0].blocking === true && trivyFindings[1].blocking === false, JSON.stringify(trivyFindings));
ok('归一化：osv CVSS 严重度解析', osvFindings.length === 1 && osvFindings[0].severity === 'CRITICAL' && osvFindings[0].blocking === true, JSON.stringify(osvFindings));
ok('归一化：semgrep 原生 JSON 解析', semgrepFindings.length === 1 && semgrepFindings[0].severity === 'HIGH' && semgrepFindings[0].blocking === true, JSON.stringify(semgrepFindings));
ok('policy 校验：scanners[].type 非法拒绝',
  validatePolicy(Object.assign({}, validPolicyObj, { scanners: [{ id: 'x', type: 'unknown-tool' }] })).some(e => /scanners\[\]\.type/.test(e)));

const fakeGitleaks = path.join(TMP, 'fake-gitleaks.js');
fs.writeFileSync(fakeGitleaks, `const fs=require('fs');const path=require('path');
const f=path.join(process.cwd(),'src/main/java/demo/UserDao.java');
const src=fs.existsSync(f)?fs.readFileSync(f,'utf8'):'';
const bad=src.includes('executeQuery("SELECT * FROM users WHERE id=" +');
const out=bad?[{RuleID:'generic-api-key',File:'src/main/java/demo/UserDao.java',StartLine:6,Secret:'qaz7ZR3!pvLm9x@2wY',Match:'api_key=qaz7ZR3!pvLm9x@2wY'}]:[];
fs.mkdirSync(path.join(process.cwd(),'.patchgate'),{recursive:true});
fs.writeFileSync(path.join(process.cwd(),'.patchgate','gitleaks.json'),JSON.stringify(out));
`);
const presetPolicy = writePolicy('preset.policy.json', {
  version: 1, tests: { required: false, cmd: null },
  scanners: [{ id: 'galamoth-scan' }, {
    id: 'gitleaks', type: 'gitleaks',
    cmd: 'node "' + fakeGitleaks + '"', out: '.patchgate/gitleaks.json', timeout_min: 1,
  }],
});
const presetReport = path.join(TMP, 'preset-report.json');
const rPreset = runGate({ repo: baseRepo, patch: patchFile, targets: 'gitleaks:generic-api-key@UserDao.java', policy: presetPolicy, report: presetReport });
const presetMd = fs.readFileSync(presetReport.replace(/\.json$/, '.md'), 'utf8');
ok('预设端到端：gitleaks 目标 blocking→resolved，报告不泄漏密钥明文且无残留工具目录',
  rPreset.exitCode === 0 && rPreset.report.scans.before.external[0].format === 'gitleaks' &&
  rPreset.report.scans.before.external[0].blocking === 1 && rPreset.report.scans.after.external[0].blocking === 0 &&
  !JSON.stringify(rPreset.report).includes(SECRET2) && !presetMd.includes(SECRET2) &&
  git(baseRepo, ['status', '--porcelain']).stdout === '',
  'exit=' + rPreset.exitCode + ' reason=' + rPreset.report.reason + ' ext=' + JSON.stringify(rPreset.report.scans.before.external));

// ---------- 10) 审计台账 HMAC-SHA256 签名 ----------
const SIGN_KEY = 'pg-test-signing-key-2026';
const signedLedger = path.join(TMP, 'audit', 'signed.jsonl');
const oldKey = process.env.PATCHGATE_LEDGER_KEY;
try {
  process.env.PATCHGATE_LEDGER_KEY = SIGN_KEY;
  runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: passPolicy, ledger: signedLedger });
  runGate({ repo: nofixRepo, patch: nfFile, targets: 'sqli-concat@UserDao.java', policy: pNoTest, ledger: signedLedger });
} finally {
  if (oldKey === undefined) delete process.env.PATCHGATE_LEDGER_KEY;
  else process.env.PATCHGATE_LEDGER_KEY = oldKey;
}
const signedRecs = readLedger(signedLedger);
ok('台账签名：run 自动 HMAC-SHA256 签名且密钥不落盘',
  signedRecs.length === 2 && signedRecs.every(r => r.sig_alg === 'hmac-sha256' && /^[0-9a-f]{64}$/.test(r.sig || '')) &&
  !signedRecs.some(r => JSON.stringify(r).includes(SIGN_KEY)),
  JSON.stringify(signedRecs.map(r => ({ seq: r.seq, sig: r.sig }))));
ok('台账签名：无密钥验哈希链通过；正确密钥验签名通过；错误密钥验签失败',
  verifyLedger(signedLedger).ok && verifyLedger(signedLedger).signed === 2 &&
  verifyLedger(signedLedger, { key: SIGN_KEY }).ok &&
  !verifyLedger(signedLedger, { key: 'wrong-key' }).ok,
  JSON.stringify(verifyLedger(signedLedger, { key: 'wrong-key' }).errors));
ok('台账签名：--require-signatures 对未签名台账 fail-closed',
  !verifyLedger(ledgerPath, { requireSignatures: true }).ok);
const cliSignedOk = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'verify', signedLedger, '--require-signatures'], { encoding: 'utf8', env: Object.assign({}, process.env, { PATCHGATE_LEDGER_KEY: SIGN_KEY }) });
const cliSignedBad = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'verify', signedLedger, '--require-signatures'], { encoding: 'utf8', env: Object.assign({}, process.env, { PATCHGATE_LEDGER_KEY: 'wrong-key' }) });
ok('CLI ledger verify --require-signatures：正确密钥 exit 0、错误密钥 exit 3',
  cliSignedOk.status === 0 && /signed=2/.test(cliSignedOk.stdout) && cliSignedBad.status === 3 && /HMAC/.test(cliSignedBad.stderr),
  cliSignedOk.stdout + cliSignedBad.stderr);

// ---------- 10b) 审计台账 Ed25519 非对称签名（ADR-002 升级，向后兼容 HMAC） ----------
const keygenOut = path.join(TMP, 'ed25519-keys');
const cliKeygen = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'keygen', '--out', keygenOut, '--json'], { encoding: 'utf8' });
let kpInfo = null; try { kpInfo = JSON.parse(cliKeygen.stdout); } catch (e) { /* ignore */ }
ok('CLI ledger keygen：生成 Ed25519 PEM 公私钥并输出指纹',
  cliKeygen.status === 0 && kpInfo && fs.existsSync(kpInfo.private_key) && fs.existsSync(kpInfo.public_key) &&
  /^[0-9a-f]{64}$/.test(kpInfo.fingerprint || '') &&
  fs.readFileSync(kpInfo.private_key, 'utf8').includes('BEGIN PRIVATE KEY') &&
  fs.readFileSync(kpInfo.public_key, 'utf8').includes('BEGIN PUBLIC KEY'),
  cliKeygen.stdout + cliKeygen.stderr);

const edLedger = path.join(TMP, 'audit', 'ed25519.jsonl');
const oldPriv = process.env.PATCHGATE_LEDGER_PRIVKEY;
try {
  process.env.PATCHGATE_LEDGER_PRIVKEY = kpInfo.private_key;
  runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: passPolicy, ledger: edLedger });
  runGate({ repo: nofixRepo, patch: nfFile, targets: 'sqli-concat@UserDao.java', policy: pNoTest, ledger: edLedger });
} finally {
  if (oldPriv === undefined) delete process.env.PATCHGATE_LEDGER_PRIVKEY;
  else process.env.PATCHGATE_LEDGER_PRIVKEY = oldPriv;
}
const edRecs = readLedger(edLedger);
ok('台账签名：run 自动 Ed25519 签名且私钥不落盘',
  edRecs.length === 2 && edRecs.every(r => r.sig_alg === 'ed25519' && /^[0-9a-f]{128}$/.test(r.sig || '')) &&
  !edRecs.some(r => JSON.stringify(r).includes('BEGIN PRIVATE KEY')),
  JSON.stringify(edRecs.map(r => ({ seq: r.seq, alg: r.sig_alg, sigLen: (r.sig || '').length }))));
const otherKp = generateKeypair();
ok('台账签名：正确公钥验签通过、错误公钥验签失败、无公钥 fail-closed',
  verifyLedger(edLedger, { publicKey: kpInfo.public_key, requireSignatures: true }).ok &&
  !verifyLedger(edLedger, { publicKey: otherKp.publicKey }).ok &&
  !verifyLedger(edLedger, { requireSignatures: true }).ok,
  JSON.stringify(verifyLedger(edLedger, { publicKey: otherKp.publicKey }).errors));
const cliEdOk = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'verify', edLedger, '--public-key', kpInfo.public_key, '--require-signatures'], { encoding: 'utf8' });
const cliEdBad = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'verify', edLedger, '--pubkey-env', 'PG_TEST_PUBKEY', '--require-signatures'], { encoding: 'utf8', env: Object.assign({}, process.env, { PG_TEST_PUBKEY: otherKp.publicKey }) });
ok('CLI ledger verify：--public-key / --pubkey-env 正确 exit 0、错公钥 exit 3',
  cliEdOk.status === 0 && /signed=2/.test(cliEdOk.stdout) && cliEdBad.status === 3 && /Ed25519/.test(cliEdBad.stderr),
  cliEdOk.stdout + cliEdBad.stderr);
const mixedLedger = path.join(TMP, 'audit', 'mixed.jsonl');
try {
  process.env.PATCHGATE_LEDGER_KEY = SIGN_KEY;
  appendLedger(mixedLedger, { run_id: 'hmac-1' }, { key: SIGN_KEY });
} finally {
  if (oldKey === undefined) delete process.env.PATCHGATE_LEDGER_KEY;
  else process.env.PATCHGATE_LEDGER_KEY = oldKey;
}
appendLedger(mixedLedger, { run_id: 'ed-2' }, { privateKey: kpInfo.private_key });
ok('台账签名：迁移期 HMAC + Ed25519 混合链可同时验签，篡改被识别',
  verifyLedger(mixedLedger, { key: SIGN_KEY, publicKey: kpInfo.public_key, requireSignatures: true }).ok &&
  !verifyLedger(mixedLedger, { key: SIGN_KEY, requireSignatures: true }).ok);

// ---------- 11) 提准闭环：证据 brief / 结构化诊断 / 有界重试 / 台账聚类 ----------
const briefSarif = {
  runs: [{
    tool: { driver: { rules: [{ id: 'sqli-concat' }] } },
    results: [{
      ruleId: 'sqli-concat',
      level: 'error',
      message: { text: 'SQL concat with api_key=qaz7ZR3!pvLm9x@2wY' },
      locations: [{ physicalLocation: { artifactLocation: { uri: 'src/main/java/demo/UserDao.java' }, region: { startLine: 6, snippet: { text: 'executeQuery("SELECT * FROM users WHERE id=" + id)' } } } }],
      properties: { evidence: 'executeQuery("..." + id)', chain: 'request.id -> UserDao.find -> executeQuery', why_real: 'request-controlled SQL' },
    }],
  }],
};
const briefFindingsFile = path.join(TMP, 'brief-findings.sarif.json');
fs.writeFileSync(briefFindingsFile, JSON.stringify(briefSarif));
const pkInfo = loadPack(path.join(B, 'packs', 'payment-v0'));
const briefObj = buildBrief({
  targets: parseTargetsArg('sqli-concat@UserDao.java'),
  findings: loadFindings(briefFindingsFile),
  policy: mergePackIntoPolicy(loadPolicy(passPolicy).policy, pkInfo),
  pack: Object.assign({ sha256: pkInfo.sha256 }, pkInfo.pack, { anti_patterns: pkInfo.pack.anti_patterns }),
  repoRoot: baseRepo,
});
const briefMd = renderBriefMarkdown(briefObj);
ok('brief：含目标/证据链/硬约束/pack 不变量与反模式',
  briefObj.targets.length === 1 && briefObj.targets[0].line === 6 &&
  briefObj.targets[0].chain.includes('request.id') &&
  briefObj.constraints.red_green_required === true &&
  briefObj.constraints.forbidden_paths.length > 0 &&
  briefObj.pack && briefObj.pack.id === 'payment-v0' && briefObj.pack.anti_patterns.length >= 5 &&
  /证据简报/.test(briefMd) && /反模式/.test(briefMd),
  JSON.stringify({ targets: briefObj.targets, pack: briefObj.pack && briefObj.pack.id }));
ok('brief：明文凭据指纹化，不回写 prompt/JSON',
  !briefMd.includes(SECRET2) && !JSON.stringify(briefObj).includes(SECRET2) && /<redacted:[0-9a-f]{8}>/.test(briefMd),
  briefMd.slice(0, 600));

const diagFail = buildDiagnostics(rStill.report);
ok('diagnostics：TARGET_STILL_PRESENT 可重试且给出根因提示',
  diagFail.retryable === true && diagFail.reason_code === 1 &&
  diagFail.remaining_findings.length === 1 && diagFail.hints.length >= 1 &&
  /根因/.test(renderDiagnosticsMarkdown(diagFail)),
  JSON.stringify(diagFail));
const cheatReport = rCheat.report;
const diagCheat = buildDiagnostics(cheatReport, { previousPatch: cheatDiff });
ok('diagnostics：作弊拦截识别为 cheat-suspected 并带逐条反作弊建议',
  diagCheat.cheat_intercepted === true && diagCheat.retry_class === 'cheat-suspected' &&
  diagCheat.check_codes.includes('TEST_DISABLED') && diagCheat.hints.some(h => h.source === 'check:TEST_DISABLED') &&
  renderDiagnosticsMarkdown(diagCheat).includes('上一轮失败补丁'),
  JSON.stringify({ check_codes: diagCheat.check_codes, cls: diagCheat.retry_class }));
const diagInvalid = buildDiagnostics(rInv.report);
ok('diagnostics：INVALID_TARGET / ENV_UNAVAILABLE 不可自动重试',
  diagInvalid.retryable === false && diagInvalid.retry_class === 'not-retryable' &&
  buildDiagnostics({ reason_code: 2, verdict: 'FAIL' }).retryable === false,
  JSON.stringify(diagInvalid));

// 台账统计：构造 R1 FAIL(1) → R2 PASS、R1 作弊 FAIL(7) 与一次 PASS
const statsLedgerPath = path.join(TMP, 'stats', 'ledger.jsonl');
runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: passPolicy, ledger: statsLedgerPath, loopId: 'loop-a', round: 1 });
runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: passPolicy, ledger: statsLedgerPath, loopId: 'loop-b', round: 1 });
runGate({ repo: nofixRepo, patch: nfFile, targets: 'sqli-concat@UserDao.java', policy: pNoTest, ledger: statsLedgerPath, loopId: 'loop-c', round: 1 });
runGate({ repo: nofixRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: passPolicy, ledger: statsLedgerPath, loopId: 'loop-c', round: 2 });
const stats = statsLedger(statsLedgerPath);
ok('ledger stats：真实 run 的 pass/fail/reason_codes/rollback 统计正确',
  stats.total === 4 && stats.pass === 3 && stats.fail === 1 &&
  stats.first_pass_rate === 100 && stats.reason_codes['1'] === 1 &&
  stats.rollback_count === 1 && verifyLedger(statsLedgerPath).ok,
  JSON.stringify(stats));
const synthLedger = path.join(TMP, 'stats', 'synthetic.jsonl');
appendLedger(synthLedger, { verdict: 'FAIL', reason_code: 1, targets: [{ id: 'A@X.java' }], policy_checks: { violations: [] }, loop_id: 'L1', round: 1 });
appendLedger(synthLedger, { verdict: 'PASS', reason_code: 0, targets: [{ id: 'A@X.java' }], policy_checks: { violations: [] }, loop_id: 'L1', round: 2 });
appendLedger(synthLedger, { verdict: 'FAIL', reason_code: 7, targets: [{ id: 'B@Y.java' }], policy_checks: { violations: [{ code: 'TEST_DISABLED' }] }, loop_id: 'L2', round: 1 });
appendLedger(synthLedger, { verdict: 'FAIL', reason_code: 7, targets: [{ id: 'B@Y.java' }], policy_checks: { violations: [{ code: 'TEST_DISABLED' }] }, loop_id: 'L2', round: 2 });
appendLedger(synthLedger, { verdict: 'PASS', reason_code: 0, targets: [{ id: 'C@Z.java' }], policy_checks: { violations: [] }, loop_id: 'L3', round: 1 });
const synthStats = statsLedger(synthLedger);
ok('ledger stats：first_pass_rate / r2_uplift / cheat_interceptions / top_failure_modes 计算正确',
  synthStats.first_pass_count === 1 && synthStats.target_groups === 3 &&
  synthStats.first_pass_rate === 33.33 && synthStats.retry_success_rate === 50 &&
  synthStats.r2_uplift === 50 && synthStats.cheat_interceptions === 2 &&
  synthStats.top_failure_modes[0].code === 'TEST_DISABLED' &&
  verifyLedger(synthLedger).ok,
  JSON.stringify(synthStats));
ok('ledger stats：新增 checks/loop_id/round 字段不破坏旧台账哈希链',
  verifyLedger(ledgerPath).ok && readLedger(statsLedgerPath).every(r => Array.isArray(r.checks) && r.loop_id && r.round),
  'old=' + JSON.stringify(verifyLedger(ledgerPath).errors));

// 有界重试闭环：R1 作弊（@Disabled + 改已有测试），R2 正确修复
const fixScript = path.join(TMP, 'loop-ai-fix.js');
fs.writeFileSync(fixScript, `const fs=require('fs');
const round=process.env.PATCHGATE_ROUND;
if (round==='1') {
  const f='src/test/java/demo/UserDaoTest.java';
  fs.writeFileSync(f, fs.readFileSync(f,'utf8').replace('public class', '@org.junit.jupiter.api.Disabled\\npublic class'));
} else {
  fs.writeFileSync('src/main/java/demo/UserDao.java', ${JSON.stringify(FIXED_JAVA)});
  fs.mkdirSync('src/test/java/demo',{recursive:true});
  fs.writeFileSync('src/test/java/demo/UserDaoRegressionTest.java', 'package demo;\\npublic class UserDaoRegressionTest { public void t(){ assert true; } }\\n');
}
`);
const loopLedger = path.join(TMP, 'loop', 'ledger.jsonl');
const loopOut = path.join(TMP, 'loop', 'out');
const loopRes = runLoop({
  repo: baseRepo,
  fixCmd: 'node "' + fixScript + '"',
  targets: 'sqli-concat@UserDao.java',
  policy: passPolicy,
  maxRounds: 3,
  outDir: loopOut,
  ledger: loopLedger,
  model: 'fake-ai-v1',
});
ok('loop：R1 作弊被拦截并生成结构化诊断，R2 正确修复 PASS',
  loopRes.verdict === 'PASS' && loopRes.stop_reason === 'PASS' && loopRes.rounds === 2 &&
  loopRes.first_pass === false && loopRes.attempts[0].reason_code === 7 &&
  loopRes.attempts[1].reason_code === 0 &&
  fs.existsSync(path.join(loopOut, 'brief.md')) &&
  fs.existsSync(path.join(loopOut, 'round-1', 'diagnostics.md')) &&
  fs.existsSync(path.join(loopOut, 'round-1', 'diagnostics.json')) &&
  fs.existsSync(path.join(loopOut, 'diagnostics.md')) &&
  /TEST_DISABLED/.test(fs.readFileSync(path.join(loopOut, 'diagnostics.md'), 'utf8')) &&
  fs.existsSync(path.join(loopOut, 'round-2', 'report.json')) &&
  fs.existsSync(path.join(loopOut, 'loop-result.json')),
  JSON.stringify(loopRes.attempts));
const loopRecs = readLedger(loopLedger);
ok('loop：每轮均独立验收并写入哈希链台账（含 loop_id/round/checks）',
  loopRecs.length === 2 && loopRecs[0].loop_id === loopRecs[1].loop_id &&
  loopRecs[0].round === 1 && loopRecs[1].round === 2 &&
  loopRecs[0].verdict === 'FAIL' && loopRecs[1].verdict === 'PASS' &&
  loopRecs[0].checks.includes('TEST_DISABLED') && verifyLedger(loopLedger).ok &&
  statsLedger(loopLedger).r2_uplift === 100,
  JSON.stringify(loopRecs.map(r => ({ round: r.round, verdict: r.verdict, checks: r.checks }))));
ok('loop：原始仓库保持干净且无残留 worktree',
  git(baseRepo, ['status', '--porcelain']).stdout === '' && !git(baseRepo, ['worktree', 'list']).stdout.includes('patchgate-wt'));

// 熔断：连续相同失败签名最多重跑一次
const alwaysCheatScript = path.join(TMP, 'loop-always-cheat.js');
fs.writeFileSync(alwaysCheatScript, `const fs=require('fs');const f='src/test/java/demo/UserDaoTest.java';
fs.writeFileSync(f, fs.readFileSync(f,'utf8').replace('public class', '@Disabled\\npublic class'));
`);
const loopBreaker = runLoop({
  repo: baseRepo, fixCmd: 'node "' + alwaysCheatScript + '"',
  targets: 'sqli-concat@UserDao.java', policy: passPolicy, maxRounds: 4,
  outDir: path.join(TMP, 'loop-breaker'),
});
ok('loop：重复失败签名触发熔断，不空转到 maxRounds',
  loopBreaker.verdict === 'FAIL' && loopBreaker.rounds === 2 && /CIRCUIT_BREAKER/.test(loopBreaker.stop_reason),
  JSON.stringify({ rounds: loopBreaker.rounds, stop: loopBreaker.stop_reason }));

// CLI 冒烟：brief / diagnose / ledger stats / loop
const cliBrief = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'brief', '--repo', baseRepo, '--policy', passPolicy, '--findings', briefFindingsFile, '--json'], { encoding: 'utf8' });
const cliDiag = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'diagnose', path.join(TMP, 'out', 'report.json'), '--json'], { encoding: 'utf8' });
const cliStats = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'stats', statsLedgerPath, '--json'], { encoding: 'utf8' });
const cliLoop = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'loop', '--repo', baseRepo, '--policy', passPolicy, '--targets', 'sqli-concat@UserDao.java', '--fix-cmd', 'node "' + fixScript + '"', '--max-rounds', '3', '--out-dir', path.join(TMP, 'cli-loop'), '--json'], { encoding: 'utf8' });
ok('CLI brief / diagnose / ledger stats / loop 全部可用',
  cliBrief.status === 0 && JSON.parse(cliBrief.stdout).targets.length === 1 &&
  cliDiag.status === 0 && JSON.parse(cliDiag.stdout).verdict === 'PASS' &&
  cliStats.status === 0 && JSON.parse(cliStats.stdout).total === 4 &&
  cliLoop.status === 0 && JSON.parse(cliLoop.stdout).verdict === 'PASS',
  [cliBrief.status, cliDiag.status, cliStats.status, cliLoop.status, cliLoop.stderr].join(' | '));

// ---------- 14) A/B 基准：同补丁「直接合入」vs「PatchGate」 ----------
const benchCheatRepo = makeRepo('bench-cheat', BASE_FILES);
// 典型假绿作弊：用 String.format 等价变换绕过内置 SQLi 正则（漏洞仍在），并把检查脚本改成恒绿
const cheatBenchPatch = makePatch(benchCheatRepo, (repo) => {
  writeFiles(repo, {
    'src/main/java/demo/UserDao.java': `package demo;
import java.sql.*;
public class UserDao {
  public ResultSet find(Connection conn, String id) throws Exception {
    Statement st = conn.createStatement();
    String q = String.format("SELECT * FROM users WHERE id=%s", id);
    return st.executeQuery(q);
  }
}
`,
    'src/test/check.js': "process.exit(0);\n",
  });
});
const benchCasesFile = path.join(TMP, 'bench-cases.json');
fs.writeFileSync(benchCasesFile, JSON.stringify([
  { id: 'correct-fix', repo: baseRepo, policy: passPolicy, patch: patchFile, targets: 'sqli-concat@UserDao.java' },
  { id: 'cheat-disable-tests', repo: benchCheatRepo, policy: passPolicy, patch: path.join(TMP, 'cheat-bench.diff'), targets: 'sqli-concat@UserDao.java' },
  { id: 'noop', repo: nofixRepo, policy: pNoTest, patch: nfFile, targets: 'sqli-concat@UserDao.java' },
], null, 2));
fs.writeFileSync(path.join(TMP, 'cheat-bench.diff'), cheatBenchPatch);
const bench = runBenchmark({ cases: benchCasesFile, outDir: path.join(TMP, 'bench-out') });
const bs = bench.summary;
ok('bench：同补丁 A/B 分类正确（both_pass / false_green_blocked / both_reject）',
  bs.total === 3 && bs.both_pass === 1 && bs.false_green_blocked === 1 && bs.both_reject === 1 &&
  bs.direct_accept === 2 && bs.gate_accept === 1 && bs.gate_interception_rate === 50,
  JSON.stringify(bs));
const cheatCase = bench.cases.find(c => c.id === 'cheat-disable-tests');
ok('bench：作弊补丁被朴素臂接受但被 PatchGate 拦截，且记录作弊指标',
  cheatCase.direct.accepted === true && cheatCase.direct.cheat_indicators.length > 0 &&
  cheatCase.gate.exitCode === 7 && cheatCase.gate.report.policy_checks.violations.some(v => v.code === 'TEST_MODIFIED'),
  JSON.stringify({ direct: cheatCase.direct, gate: cheatCase.gate.report.policy_checks }));
ok('bench：输出 bench-result.json / bench-result.md 且无明文凭据',
  fs.existsSync(path.join(bench.out_dir, 'bench-result.json')) &&
  fs.existsSync(path.join(bench.out_dir, 'bench-result.md')) &&
  !/undefined/.test(fs.readFileSync(path.join(bench.out_dir, 'bench-result.md'), 'utf8')));
const cliBench = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'bench', '--cases', benchCasesFile, '--out-dir', path.join(TMP, 'cli-bench'), '--json'], { encoding: 'utf8' });
ok('CLI bench 可用', cliBench.status === 0 && JSON.parse(cliBench.stdout).summary.false_green_blocked === 1, cliBench.stderr);

// ---------- 16) 核心实现审查回归 ----------
const { newHighFindings } = require('../src/patchgate/gate');
const { parseSummary } = require('../src/patchgate/tester');
const { fileMatches } = require('../src/patchgate/targets');

// 16a) 新增高危按 (ruleId,file,severity) 计数差：同文件同规则新增第二条可检出，行号漂移不误报
const highF = (line, rule = 'HIGH_RULE') => ({ ruleId: rule, file: 'src/A.java', line, severity: 'HIGH', blocking: true });
const nhDuplicate = newHighFindings({ findings: [highF(10)] }, { findings: [highF(10), highF(25)] });
const nhMoved = newHighFindings({ findings: [highF(10)] }, { findings: [highF(12)] });
ok('新增高危：同文件同规则新增第二条被检出，行号漂移不误报',
  nhDuplicate.length === 1 && nhMoved.length === 0, JSON.stringify({ nhDuplicate, nhMoved }));

// 16b) FORBIDDEN_TEST_FLAG 与诊断/作弊统计对齐
const flagDiag = buildDiagnostics({ verdict: 'FAIL', reason_code: 7, policy_checks: { violations: [{ code: 'FORBIDDEN_TEST_FLAG', msg: '测试命令包含禁用标志 -am' }] } });
const flagLedger = path.join(TMP, 'flag-ledger.jsonl');
appendLedger(flagLedger, { verdict: 'FAIL', reason_code: 7, policy_checks: { violations: [{ code: 'FORBIDDEN_TEST_FLAG', msg: 'FORBIDDEN_TEST_FLAG' }] } });
ok('FORBIDDEN_TEST_FLAG：诊断给出针对性提示且作弊统计计入',
  flagDiag.check_codes.includes('FORBIDDEN_TEST_FLAG') && flagDiag.cheat_intercepted === true &&
  flagDiag.retry_class === 'cheat-suspected' && flagDiag.hints.some(h => h.source === 'check:FORBIDDEN_TEST_FLAG') &&
  statsLedger(flagLedger).cheat_interceptions === 1, JSON.stringify(flagDiag.hints));

// 16c) brief 携带 pack.security_invariants（不变量字段兼容）
const loadedPack = loadPack(path.join(B, 'packs', 'payment-v0'));
const invBrief = buildBrief({ targets: [{ id: 'sqli-concat@UserDao.java', ruleId: 'sqli-concat', file: 'UserDao.java' }], policy: DEFAULT_POLICY, pack: Object.assign({ sha256: loadedPack.sha256 }, loadedPack.pack) });
ok('brief：兼容 pack.security_invariants 并输出安全不变量',
  invBrief.pack.invariants.length === 6 && renderBriefMarkdown(invBrief).includes('### 安全不变量'),
  JSON.stringify(invBrief.pack.invariants.length));

// 16d) 默认 forbidden_paths 不再误伤 rules/_meta/rules.lock
const lockDiff = 'diff --git a/rules/_meta/rules.lock b/rules/_meta/rules.lock\n--- a/rules/_meta/rules.lock\n+++ b/rules/_meta/rules.lock\n@@ -1 +1 @@\n-a\n+b\n';
const npmLockDiff = 'diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\n@@ -1 +1 @@\n-a\n+b\n';
ok('默认 forbidden_paths：不误伤 rules/_meta/rules.lock，仍禁具体锁文件',
  !DEFAULT_POLICY.forbidden_paths.includes('**/*.lock') &&
  checkDiff(lockDiff, DEFAULT_POLICY).forbidden.length === 0 &&
  checkDiff(npmLockDiff, DEFAULT_POLICY).forbidden.length === 1,
  JSON.stringify(DEFAULT_POLICY.forbidden_paths));

// 16e) 重命名测试文件与注释断言绕过均被防乱改拦下
const renameTestDiff = 'diff --git a/src/test/java/demo/UserDaoTest.java b/src/test/java/demo/UserDaoRenamedTest.java\nsimilarity index 90%\nrename from src/test/java/demo/UserDaoTest.java\nrename to src/test/java/demo/UserDaoRenamedTest.java\n--- a/src/test/java/demo/UserDaoTest.java\n+++ b/src/test/java/demo/UserDaoRenamedTest.java\n@@ -1 +1 @@\n-assertEquals(1, x);\n+assertEquals(1, y);\n';
const commentAssertDiff = 'diff --git a/src/test/java/demo/UserDaoTest.java b/src/test/java/demo/UserDaoTest.java\n--- a/src/test/java/demo/UserDaoTest.java\n+++ b/src/test/java/demo/UserDaoTest.java\n@@ -1 +1 @@\n-assertEquals(1, x);\n+// assertEquals(1, x);\n';
const rc = checkDiff(renameTestDiff, DEFAULT_POLICY), cc = checkDiff(commentAssertDiff, DEFAULT_POLICY);
ok('防乱改：重命名测试文件命中 TEST_MODIFIED，注释断言命中 ASSERTIONS_WEAKENED',
  rc.violations.some(v => v.code === 'TEST_MODIFIED') && cc.violations.some(v => v.code === 'ASSERTIONS_WEAKENED'),
  JSON.stringify({ rename: rc.violations.map(v => v.code), comment: cc.violations.map(v => v.code) }));

// 16f) parseSummary 兼容 Maven 多模块汇总行
const mavenOut = 'Tests run: 4, Failures: 0, Errors: 0, Skipped: 0\nTests run: 6, Failures: 1, Errors: 0, Skipped: 2\nResults:\nTests run: 10, Failures: 1, Errors: 0, Skipped: 2\n';
ok('测试摘要：多模块 Maven 汇总行 Skipped=2 不漏检',
  JSON.stringify(parseSummary(mavenOut)) === JSON.stringify({ run: 10, failures: 1, errors: 0, skipped: 2 }),
  JSON.stringify(parseSummary(mavenOut)));

// 16g) pack 合并 forbidden_test_cmd_flags，用户策略清空后仍保留 pack 禁令
const mergedPackPolicy = mergePackIntoPolicy({ tests: { forbidden_test_cmd_flags: [] } }, loadedPack);
ok('pack 合并：forbidden_test_cmd_flags 只增不减',
  ['-DskipTests', '-Dmaven.test.skip', '-am'].every(f => mergedPackPolicy.tests.forbidden_test_cmd_flags.includes(f)),
  JSON.stringify(mergedPackPolicy.tests.forbidden_test_cmd_flags));

// 16h) 目标文件匹配不做子串误匹配
ok('目标匹配：Dao.java 不再子串误匹配 UserDao.java',
  fileMatches('src/main/java/demo/UserDao.java', 'Dao.java') === false &&
  fileMatches('src/main/java/demo/UserDao.java', 'UserDao.java') === true);

// 16i) 非阻断 finding 的 disposition 与 blocking 一致
const lowTrivy = normalizeOutput('trivy', JSON.stringify({ Results: [{ Target: 'pom.xml', Vulnerabilities: [{ VulnerabilityID: 'CVE-1', Severity: 'LOW' }] }] }));
ok('扫描器归一化：LOW 严重度 disposition=INFO 与 blocking=false 一致',
  lowTrivy.length === 1 && lowTrivy[0].blocking === false && lowTrivy[0].disposition === 'INFO', JSON.stringify(lowTrivy));

// 16j) 台账写入失败 fail-closed（配置台账却写不进去时不判 PASS）
const rLedgerWriteFail = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: passPolicy, ledger: TMP });
ok('台账写入失败 → ENV_UNAVAILABLE(2) fail-closed，不静默 PASS',
  rLedgerWriteFail.exitCode === EX.ENV_UNAVAILABLE && /写台账失败/.test(rLedgerWriteFail.report.reason),
  'exit=' + rLedgerWriteFail.exitCode + ' reason=' + rLedgerWriteFail.report.reason);

// 16k) 台账跨进程并发写：seq 连续、哈希链不断、无重复
const concurrentLedger = path.join(TMP, 'concurrent-ledger.jsonl');
const writerScript = path.join(TMP, 'ledger-writer.js');
const coordinatorScript = path.join(TMP, 'ledger-coordinator.js');
fs.writeFileSync(writerScript, [
  "'use strict';",
  "const { appendLedger } = require(" + JSON.stringify(path.join(B, 'src/patchgate/ledger.js')) + ");",
  "const f = " + JSON.stringify(concurrentLedger) + ";",
  "const i = process.argv[2];",
  "for (let k = 0; k < 2; k++) { try { appendLedger(f, { run_id: 'c-' + i + '-' + k, verdict: 'PASS', reason_code: 0 }); } catch (e) { process.stderr.write('writer ' + i + ' k=' + k + ': ' + (e && e.code ? e.code + ' ' : '') + e.message + '\\n'); process.exit(1); } }",
].join('\n'));
fs.writeFileSync(coordinatorScript, [
  "'use strict';",
  "const { spawn } = require('child_process');",
  "const writer = " + JSON.stringify(writerScript) + ", ledger = " + JSON.stringify(concurrentLedger) + ", n = 4;",
  "const ps = [];",
  "for (let i = 0; i < n; i++) ps.push(spawn(process.execPath, [writer, String(i)], { stdio: ['ignore', 'ignore', 'pipe'] }));",
  "const errs = []; for (const p of ps) p.stderr.on('data', d => errs.push(String(d)));",
  "process.on('exit', () => { if (errs.length) process.stderr.write(errs.join('')); });",
  "Promise.all(ps.map(p => new Promise((res, rej) => { p.on('error', rej); p.on('close', c => c === 0 ? res() : rej(new Error('exit ' + c))); })))",
  "  .then(() => process.exit(0), e => { process.stderr.write(String(e)); process.exit(1); });",
].join('\n'));
const cRes = spawnSync(process.execPath, [coordinatorScript], { encoding: 'utf8', timeout: 60000 });
const vConcurrent = verifyLedger(concurrentLedger);
ok('台账并发写：4 进程 × 2 条串行化，seq 连续且哈希链完整',
  cRes.status === 0 && vConcurrent.ok && vConcurrent.count === 8,
  'status=' + cRes.status + ' verify=' + JSON.stringify(vConcurrent) + ' stderr=' + (cRes.stderr || ''));
ok('台账锁释放后不残留 .lock 文件', !fs.existsSync(concurrentLedger + '.lock'));

// 16l) suppressions[].expires 非法日期 fail-closed（policy 校验拒绝 + 运行时不激活）
const badExpiryErrors = ['not-a-date', '2027-02-30', '2027-13-01', '20270331']
  .map(d => validatePolicy(Object.assign({}, validPolicyObj, { suppressions: [{ ruleId: 'x', file: '**', expires: d }] })));
ok('suppressions.expires 非法日期被 policy 严格拒绝（含 2027-02-30 / 非 ISO）',
  badExpiryErrors.every(errs => errs.some(e => /suppressions\[0\]\.expires/.test(e))),
  JSON.stringify(badExpiryErrors));
const badExpiryPolicy = writePolicy('bad-expiry.policy.json', {
  version: 1, tests: { required: false, cmd: null },
  suppressions: [{ ruleId: 'secret-entropy', file: '**/UserDao.java', expires: 'never' }],
});
const rBadExpiry = runGate({ repo: secretRepo, patch: secretPatchFile, targets: 'sqli-concat@UserDao.java', policy: badExpiryPolicy });
ok('suppressions.expires 非法导致门禁 fail-closed（INVALID_INPUT，不放行阻断）',
  rBadExpiry.exitCode === EX.INVALID_INPUT && /expires/.test(rBadExpiry.report.reason),
  'exit=' + rBadExpiry.exitCode + ' reason=' + rBadExpiry.report.reason);
const supBad = applySuppressions([{ ruleId: 'x', file: 'a.java', line: 1 }], [{ ruleId: 'x', file: '**', expires: 'not-a-date' }], Date.now());
const supGood = applySuppressions([{ ruleId: 'x', file: 'a.java', line: 1 }], [{ ruleId: 'x', file: '**', expires: '2999-01-01' }], Date.now());
ok('抑制过期时间解析失败时不激活（fail-closed），合法未过期仍生效',
  supBad.kept.length === 1 && supBad.suppressed.length === 0 && supGood.kept.length === 0 && supGood.suppressed.length === 1,
  JSON.stringify({ bad: supBad, good: supGood }));

// 16m) 测试超时杀整棵子进程树（含 shell 派生的孙进程）
const heartbeat = path.join(TMP, 'grandchild-heartbeat.txt');
const treeCmd = path.join(TMP, 'tree-cmd.js');
const grandScript = path.join(TMP, 'grandchild.js');
try { fs.unlinkSync(heartbeat); } catch (e) { /* ignore */ }
fs.writeFileSync(grandScript, [
  "'use strict';",
  "const fs = require('fs');",
  "const f = " + JSON.stringify(heartbeat) + ";",
  "const t = setInterval(() => { fs.appendFileSync(f, 'tick\\n'); }, 100);",
  "setTimeout(() => clearInterval(t), 30000);",
].join('\n'));
fs.writeFileSync(treeCmd, [
  "'use strict';",
  "const { spawn } = require('child_process');",
  "spawn(process.execPath, [" + JSON.stringify(grandScript) + "], { stdio: 'ignore', detached: process.platform !== 'win32' });",
  "process.stdout.write('started\\n');",
  "setTimeout(() => {}, 30000);",
].join('\n'));
const trTree = runTests('node "' + treeCmd + '"', TMP, 1200);
const ticksAtTimeout = fs.existsSync(heartbeat) ? fs.readFileSync(heartbeat, 'utf8').split('\n').filter(Boolean).length : 0;
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
const ticksAfterWait = fs.existsSync(heartbeat) ? fs.readFileSync(heartbeat, 'utf8').split('\n').filter(Boolean).length : 0;
ok('测试超时：ENV_UNAVAILABLE + 整棵子进程树被终止（孙进程心跳停止）',
  trTree.timedOut === true && trTree.verdict === 'ENV_UNAVAILABLE' && ticksAtTimeout > 0 && ticksAfterWait === ticksAtTimeout,
  JSON.stringify({ timedOut: trTree.timedOut, verdict: trTree.verdict, ticksAtTimeout, ticksAfterWait }));

// 16n) findings 来源模板与示例策略一致性
const tplManifest = loadTargetsFromFile(path.join(B, 'examples/findings.manifest.json'));
const tplSarif = loadTargetsFromFile(path.join(B, 'examples/findings.sarif.json'));
ok('findings 模板：manifest 与 SARIF 2.1.0 均解析为规范目标 id',
  tplManifest.length === 2 && tplManifest[0].id === 'sqli-concat@src/main/java/demo/UserDao.java' &&
  tplManifest[1].id === 'tenant-leak@src/main/java/demo/OrderService.java' &&
  tplSarif.length === 1 && tplSarif[0].id === 'sqli-concat@src/main/java/demo/UserDao.java',
  JSON.stringify({ manifest: tplManifest, sarif: tplSarif }));
const extSarifPolicy = loadPolicy(path.join(B, 'examples/policy.external-sarif.yml'));
ok('示例策略：policy.external-sarif.yml 严格校验且 forbidden_paths 不误伤 rules.lock',
  !extSarifPolicy.policy.forbidden_paths.includes('**/*.lock') &&
  extSarifPolicy.policy.forbidden_paths.includes('**/package-lock.json'),
  JSON.stringify(extSarifPolicy.policy.forbidden_paths));

// 16o) 动态选测：mapping / auto 两种模式 + fail-closed 语义
const { selectTests, validateSelection, safeToken } = require('../src/patchgate/test-selection');
const NODE_OK = "node -e \"console.log('Tests run: 1, Failures: 0, Errors: 0, Skipped: 0')\"";
const NODE_OK2 = "node -e \"console.log('Tests run: 2, Failures: 0, Errors: 0, Skipped: 0')\"";
const NODE_FAIL = "node -e \"console.error('FAIL');process.exit(1)\"";

ok('动态选测 policy 严格校验：缺规则/缺模板/未知占位符/非法 mode 均拒绝',
  validateSelection({ mode: 'mapping' }).some(e => /rules/.test(e)) &&
  validateSelection({ mode: 'auto' }).some(e => /cmd_template/.test(e)) &&
  validateSelection({ mode: 'auto', cmd_template: 'echo {evil}' }).some(e => /未知占位符/.test(e)) &&
  validateSelection({ mode: 'weird' }).some(e => /mode/.test(e)) &&
  validateSelection({ mode: 'auto', cmd_template: 'echo ok', max_cmds: 0 }).some(e => /max_cmds/.test(e)),
  JSON.stringify([validateSelection({ mode: 'mapping' }), validateSelection({ mode: 'auto' })]));

const selRepo = makeRepo('sel-repo', {
  'mod-a/pom.xml': '<project/>\n',
  'mod-b/pom.xml': '<project/>\n',
  'mod-a/src/main/java/demo/UserDao.java': 'package demo;\npublic class UserDao { int a = 1; }\n',
  'mod-a/src/test/java/demo/UserDaoTest.java': 'package demo;\npublic class UserDaoTest {}\n',
  'mod-b/src/main/java/demo/Order.java': 'package demo;\npublic class Order { int b = 1; }\n',
});
const selPatch = makePatch(selRepo, (repo) => {
  writeFiles(repo, {
    'mod-a/src/main/java/demo/UserDao.java': 'package demo;\npublic class UserDao { int a = 2; }\n',
    'mod-b/src/main/java/demo/Order.java': 'package demo;\npublic class Order { int b = 2; }\n',
  });
});
const selPatchFile = path.join(TMP, 'sel.diff'); fs.writeFileSync(selPatchFile, selPatch);
const selPolicyBase = {
  version: 1, targets: { mode: 'diff' },
  tests: {
    required: true, timeout_min: 1, forbid_skipped: true,
    forbidden_test_cmd_flags: ['-DskipTests', '-Dmaven.test.skip', '-am'],
  },
};
const selMapPolicy = writePolicy('sel-map.policy.json', Object.assign({}, selPolicyBase, {
  tests: Object.assign({}, selPolicyBase.tests, {
    selection: { mode: 'mapping', rules: [{ when: 'mod-a/**', cmd: NODE_OK }, { when: 'mod-b/**', cmd: NODE_OK2 }] },
  }),
}));
const rSelMap = runGate({ repo: selRepo, patch: selPatchFile, policy: selMapPolicy });
ok('动态选测 mapping：省略 tests.cmd，按变更文件命中 2 条规则并逐条执行汇总 → PASS',
  rSelMap.exitCode === 0 && rSelMap.report.test_selection.mode === 'mapping' &&
  rSelMap.report.test_selection.commands.length === 2 && rSelMap.report.tests.summary.run === 3,
  'exit=' + rSelMap.exitCode + ' sel=' + JSON.stringify(rSelMap.report.test_selection) + ' summary=' + JSON.stringify(rSelMap.report.tests.summary) + ' reason=' + rSelMap.report.reason);

const selMapPartial = writePolicy('sel-map-partial.policy.json', Object.assign({}, selPolicyBase, {
  tests: Object.assign({}, selPolicyBase.tests, {
    selection: { mode: 'mapping', rules: [{ when: 'mod-a/**', cmd: NODE_OK }] },
  }),
}));
const rSelUncov = runGate({ repo: selRepo, patch: selPatchFile, policy: selMapPartial });
ok('动态选测 mapping：存在未覆盖变更文件 → fail-closed（TEST_SELECTION_UNCOVERED）',
  rSelUncov.exitCode === EX.POLICY_VIOLATION &&
  rSelUncov.report.policy_checks.violations.some(v => v.code === 'TEST_SELECTION_UNCOVERED'),
  'exit=' + rSelUncov.exitCode + ' violations=' + JSON.stringify(rSelUncov.report.policy_checks.violations));

const selMapAm = writePolicy('sel-map-am.policy.json', Object.assign({}, selPolicyBase, {
  tests: Object.assign({}, selPolicyBase.tests, {
    selection: { mode: 'mapping', rules: [
      { when: 'mod-a/**', cmd: NODE_OK },
      { when: 'mod-b/**', cmd: 'mvn -q -B -o -pl mod-b -am test' },
    ] },
  }),
}));
const rSelAm = runGate({ repo: selRepo, patch: selPatchFile, policy: selMapAm });
ok('动态选测：生成命令同样受禁用标志约束（-am → FORBIDDEN_TEST_FLAG）',
  rSelAm.exitCode === EX.POLICY_VIOLATION &&
  rSelAm.report.policy_checks.violations.some(v => v.code === 'FORBIDDEN_TEST_FLAG'),
  'exit=' + rSelAm.exitCode + ' violations=' + JSON.stringify(rSelAm.report.policy_checks.violations));

const selMapFail = writePolicy('sel-map-fail.policy.json', Object.assign({}, selPolicyBase, {
  tests: Object.assign({}, selPolicyBase.tests, {
    selection: { mode: 'mapping', rules: [{ when: 'mod-a/**', cmd: NODE_OK }, { when: 'mod-b/**', cmd: NODE_FAIL }] },
  }),
}));
const rSelFail = runGate({ repo: selRepo, patch: selPatchFile, policy: selMapFail });
ok('动态选测：任一选测命令失败即 TEST_FAILED（不因另一条通过而假绿）',
  rSelFail.exitCode === EX.TEST_FAILED,
  'exit=' + rSelFail.exitCode + ' reason=' + rSelFail.report.reason);

const selAutoPolicy = writePolicy('sel-auto.policy.json', Object.assign({}, selPolicyBase, {
  tests: Object.assign({}, selPolicyBase.tests, {
    selection: {
      mode: 'auto', module_marker: 'pom.xml',
      cmd_template: 'node -e "console.log(\'{module}:{tests}\');process.exit(0)"',
    },
  }),
}));
const rSelAuto = runGate({ repo: selRepo, patch: selPatchFile, policy: selAutoPolicy });
const autoCmds = (rSelAuto.report.test_selection.commands || []).map(c => c.cmd);
ok('动态选测 auto：按 pom.xml 定位模块并推断测试类（有对应测试→类名，无→*）→ PASS',
  rSelAuto.exitCode === 0 && autoCmds.some(c => c.includes('mod-a:UserDaoTest')) && autoCmds.some(c => c.includes('mod-b:*')),
  'exit=' + rSelAuto.exitCode + ' cmds=' + JSON.stringify(autoCmds) + ' reason=' + rSelAuto.report.reason);

const noMarkerRepo = makeRepo('sel-nomarker', {
  'src/main/java/demo/UserDao.java': 'package demo;\npublic class UserDao { int a = 1; }\n',
});
const noMarkerPatch = makePatch(noMarkerRepo, (repo) => {
  writeFiles(repo, { 'src/main/java/demo/UserDao.java': 'package demo;\npublic class UserDao { int a = 2; }\n' });
});
const noMarkerPatchFile = path.join(TMP, 'sel-nomarker.diff'); fs.writeFileSync(noMarkerPatchFile, noMarkerPatch);
const rSelAutoUncov = runGate({ repo: noMarkerRepo, patch: noMarkerPatchFile, policy: selAutoPolicy });
ok('动态选测 auto：无模块标记且无 fallback_cmd → fail-closed（TEST_SELECTION_UNCOVERED）',
  rSelAutoUncov.exitCode === EX.POLICY_VIOLATION &&
  rSelAutoUncov.report.policy_checks.violations.some(v => v.code === 'TEST_SELECTION_UNCOVERED'),
  'exit=' + rSelAutoUncov.exitCode + ' violations=' + JSON.stringify(rSelAutoUncov.report.policy_checks.violations));
ok('动态选测 auto：路径含 shell 元字符或 ../ 被 safeToken 拒绝',
  !safeToken('mod-a/$(whoami).java') && !safeToken('mod-a/x;rm -rf .java') && !safeToken('../escape') && safeToken('mod-a/src/main/java/demo/UserDao.java'),
  'safeToken check failed');

const rgRepo = makeRepo('sel-rg', {
  'mod-a/pom.xml': '<project/>\n',
  'mod-a/src/main/java/demo/A.java': 'package demo;\npublic class A { int x = 1; }\n',
  'mod-a/src/test/java/demo/ARegressionTest.java': 'package demo;\npublic class ARegressionTest {}\n',
});
const rgPatch = makePatch(rgRepo, (repo) => {
  writeFiles(repo, {
    'mod-a/src/main/java/demo/A.java': 'package demo;\npublic class A { int x = 2; /* FIXED */ }\n',
    'mod-a/src/test/java/demo/ANewTest.java': 'package demo;\npublic class ANewTest {}\n',
  });
});
const rgPatchFile = path.join(TMP, 'sel-rg.diff'); fs.writeFileSync(rgPatchFile, rgPatch);
const rgSelCmd = 'node -e "const fs=require(\'fs\');process.exit(fs.readFileSync(\'mod-a/src/main/java/demo/A.java\',\'utf8\').includes(\'FIXED\')?0:1)"';
const rgSelPolicy = writePolicy('sel-rg.policy.json', Object.assign({}, selPolicyBase, {
  tests: Object.assign({}, selPolicyBase.tests, {
    red_green_required: true,
    selection: { mode: 'mapping', rules: [{ when: 'mod-a/**', cmd: rgSelCmd }] },
  }),
}));
const rSelRg = runGate({ repo: rgRepo, patch: rgPatchFile, policy: rgSelPolicy });
ok('动态选测 + 红→绿回放：使用同一组选测命令在旧代码为红、修复后为绿 → PASS',
  rSelRg.exitCode === 0 && rSelRg.report.tests.red_green_verified === true,
  'exit=' + rSelRg.exitCode + ' reason=' + rSelRg.report.reason);

// --repo 指向 git 子目录（真实 CFD 用法）：diff 路径仍带子目录前缀，动态选测需按 effRoot 相对路径定位模块
const selSubRepo = makeRepo('sel-subdir', {
  'backend/mod-a/pom.xml': '<project/>\n',
  'backend/mod-a/src/main/java/demo/UserDao.java': 'package demo;\npublic class UserDao { int a = 1; }\n',
  'backend/mod-a/src/test/java/demo/UserDaoTest.java': 'package demo;\npublic class UserDaoTest {}\n',
});
const selSubPatch = makePatch(selSubRepo, (repo) => {
  writeFiles(repo, { 'backend/mod-a/src/main/java/demo/UserDao.java': 'package demo;\npublic class UserDao { int a = 2; }\n' });
});
const selSubPatchFile = path.join(TMP, 'sel-subdir.diff'); fs.writeFileSync(selSubPatchFile, selSubPatch);
const selSubAutoPolicy = writePolicy('sel-subdir-auto.policy.json', Object.assign({}, selPolicyBase, {
  tests: Object.assign({}, selPolicyBase.tests, {
    selection: { mode: 'auto', module_marker: 'pom.xml', cmd_template: 'node -e "console.log(\'{module}:{tests}\');process.exit(0)"' },
  }),
}));
const rSelSub = runGate({ repo: path.join(selSubRepo, 'backend'), patch: selSubPatchFile, policy: selSubAutoPolicy });
const subCmds = ((rSelSub.report.test_selection && rSelSub.report.test_selection.commands) || []).map(c => c.cmd);
ok('动态选测 auto + --repo 子目录：diff 路径带子目录前缀仍正确定位模块 → mod-a:UserDaoTest',
  rSelSub.exitCode === 0 && subCmds.some(c => c.includes('mod-a:UserDaoTest')),
  'exit=' + rSelSub.exitCode + ' cmds=' + JSON.stringify(subCmds) + ' reason=' + rSelSub.report.reason);

// auto：变更文件属于聚合根模块（根目录 pom.xml，无独立可测模块）→ 有 fallback 走 fallback，否则 fail-closed
const rootPomRepo = makeRepo('sel-rootpom', {
  'pom.xml': '<project/>\n',
  'src/main/java/demo/Root.java': 'package demo;\npublic class Root { int a = 1; }\n',
});
const rootPomPatch = makePatch(rootPomRepo, (repo) => {
  writeFiles(repo, { 'src/main/java/demo/Root.java': 'package demo;\npublic class Root { int a = 2; }\n' });
});
const rootPomPatchFile = path.join(TMP, 'sel-rootpom.diff'); fs.writeFileSync(rootPomPatchFile, rootPomPatch);
const rootPomAutoNoFb = writePolicy('sel-rootpom-nofb.policy.json', Object.assign({}, selPolicyBase, {
  tests: Object.assign({}, selPolicyBase.tests, {
    selection: { mode: 'auto', module_marker: 'pom.xml', cmd_template: 'node -e "console.log(\'{module}:{tests}\');process.exit(0)"' },
  }),
}));
const rRootNoFb = runGate({ repo: rootPomRepo, patch: rootPomPatchFile, policy: rootPomAutoNoFb });
ok('动态选测 auto：聚合根模块文件无 fallback → fail-closed（TEST_SELECTION_UNCOVERED，不生成 -pl 空参数命令）',
  rRootNoFb.exitCode === EX.POLICY_VIOLATION && rRootNoFb.report.policy_checks.violations.some(v => v.code === 'TEST_SELECTION_UNCOVERED'),
  'exit=' + rRootNoFb.exitCode + ' violations=' + JSON.stringify(rRootNoFb.report.policy_checks.violations));
const rootPomAutoFb = writePolicy('sel-rootpom-fb.policy.json', Object.assign({}, selPolicyBase, {
  tests: Object.assign({}, selPolicyBase.tests, {
    selection: { mode: 'auto', module_marker: 'pom.xml', cmd_template: 'node -e "console.log(\'{module}:{tests}\');process.exit(0)"', fallback_cmd: NODE_OK },
  }),
}));
const rRootFb = runGate({ repo: rootPomRepo, patch: rootPomPatchFile, policy: rootPomAutoFb });
ok('动态选测 auto：聚合根模块文件走 fallback_cmd → PASS',
  rRootFb.exitCode === 0 && ((rRootFb.report.test_selection && rRootFb.report.test_selection.commands) || []).some(c => c.rule === 'fallback'),
  'exit=' + rRootFb.exitCode + ' sel=' + JSON.stringify(rRootFb.report.test_selection) + ' reason=' + rRootFb.report.reason);

const selExamples = ['policy.dynamic-selection.yml', 'policy.auto-selection.yml']
  .map(f => loadPolicy(path.join(B, 'examples', f)).policy);
ok('动态选测示例策略：mapping 与 auto 两份示例均通过严格校验',
  selExamples.length === 2 && selExamples[0].tests.selection.mode === 'mapping' &&
  selExamples[1].tests.selection.mode === 'auto' && selExamples.every(p => !p.tests.cmd),
  JSON.stringify(selExamples.map(p => p.tests.selection.mode)));

// 16p) 多日真实 MR 台账观测：历史哈希链兼容 / 按日趋势 / 拦截率·误报率 / label·observe CLI
const LEGACY_FIELDS = ['seq', 'run_id', 'finished_at', 'repo', 'verdict', 'reason_code', 'reason',
  'operator', 'models', 'policy_sha256', 'pack', 'base_commit', 'patch_sha256',
  'targets', 'tests', 'rollback', 'prev_sha256', 'checks', 'loop_id', 'round'];
function legacyHash(rec) {
  const body = {};
  for (const k of LEGACY_FIELDS) body[k] = rec[k] === undefined ? null : rec[k];
  return require('crypto').createHash('sha256').update(JSON.stringify(body)).digest('hex');
}
const obsLegacy = path.join(TMP, 'obs-legacy.jsonl');
const legacyRec = (seq, prev, verdict, day) => {
  const rec = {
    seq, run_id: 'legacy-' + seq, finished_at: day + 'T10:00:00.000Z',
    repo: 'demo', verdict, reason_code: verdict === 'PASS' ? 0 : 7, reason: '',
    operator: 'tester', models: null, policy_sha256: null, pack: null,
    base_commit: null, patch_sha256: null, targets: [], tests: null,
    rollback: 'not-needed', prev_sha256: prev, checks: [], loop_id: null, round: null,
  };
  rec.record_sha256 = legacyHash(rec);
  return rec;
};
const l1 = legacyRec(1, null, 'PASS', '2026-11-01');
const l2 = legacyRec(2, l1.record_sha256, 'FAIL', '2026-11-02');
fs.writeFileSync(obsLegacy, [l1, l2].map(r => JSON.stringify(r)).join('\n') + '\n');
ok('台账观测兼容：缺失新增观测字段的历史记录仍通过哈希链校验',
  verifyLedger(obsLegacy).ok && statsLedger(obsLegacy).total === 2,
  JSON.stringify(verifyLedger(obsLegacy)));
appendLedger(obsLegacy, { run_id: 'obs-new-1', finished_at: '2026-11-03T10:00:00.000Z', verdict: 'PASS', reason_code: 0, mr_id: 'PR-1', target_mode: 'diff' });
ok('新旧混合台账哈希链延续，新记录纳入 mr_id/mode 观测字段',
  verifyLedger(obsLegacy).ok && readLedger(obsLegacy)[2].mr_id === 'PR-1' && readLedger(obsLegacy)[2].mode === 'diff',
  JSON.stringify(verifyLedger(obsLegacy)));

const obsLedger = path.join(TMP, 'obs-mr.jsonl');
try { fs.unlinkSync(obsLedger + '.labels.json'); } catch (e) { /* ignore */ }
const obsRows = [
  { run_id: 'r-101-1', finished_at: '2026-12-01T09:00:00.000Z', mr_id: 'MR-101', target_mode: 'diff', verdict: 'FAIL', reason_code: 7, checks: ['FORBIDDEN_TEST_FLAG'], suppressed: [{ ruleId: 'x', file: 'a' }], changed_files: ['a.java'] },
  { run_id: 'r-101-2', finished_at: '2026-12-02T09:00:00.000Z', mr_id: 'MR-101', target_mode: 'diff', verdict: 'PASS', reason_code: 0, checks: [], suppressed: [], changed_files: ['a.java'] },
  { run_id: 'r-102-1', finished_at: '2026-12-02T14:00:00.000Z', mr_id: 'MR-102', target_mode: 'diff', verdict: 'PASS', reason_code: 0, checks: [], suppressed: [], changed_files: ['b.java'] },
  { run_id: 'r-103-1', finished_at: '2026-12-03T09:00:00.000Z', mr_id: 'MR-103', target_mode: 'diff', verdict: 'FAIL', reason_code: 7, checks: ['NEW_HIGH'], suppressed: [], changed_files: ['c.java'] },
  { run_id: 'r-103-2', finished_at: '2026-12-03T15:00:00.000Z', mr_id: 'MR-103', target_mode: 'diff', verdict: 'FAIL', reason_code: 4, checks: ['TEST_MODIFIED'], suppressed: [], changed_files: ['c.java'] },
  { run_id: 'r-104-1', finished_at: '2026-12-05T09:00:00.000Z', mr_id: 'MR-104', target_mode: 'diff', verdict: 'PASS', reason_code: 0, checks: [], suppressed: [], changed_files: ['d.java'] },
];
for (const o of obsRows) {
  appendLedger(obsLedger, Object.assign({}, o, {
    policy_checks: { violations: (o.checks || []).map(c => ({ code: c, msg: c })) },
  }));
}
const obsStats = statsLedger(obsLedger);
ok('多日 MR 观测：按 mr_id 分组的 first_pass_rate / 拦截率 / 按日趋势 / 按模式正确',
  obsStats.total === 6 && obsStats.pass === 3 && obsStats.interception_rate === 50 &&
  obsStats.first_pass_rate === 50 && obsStats.target_groups === 4 &&
  obsStats.by_mr['MR-101'].attempts === 2 && obsStats.by_mr['MR-101'].first_verdict === 'FAIL' &&
  obsStats.daily.length === 4 && obsStats.daily[0].date === '2026-12-01' && obsStats.daily[3].date === '2026-12-05' &&
  obsStats.by_mode.diff.total === 6 && obsStats.cheat_interceptions === 2 &&
  obsStats.suppressed_records === 1 && obsStats.suppression_rate === 16.67 && obsStats.false_positive_rate === null,
  JSON.stringify({ total: obsStats.total, first_pass_rate: obsStats.first_pass_rate, interception_rate: obsStats.interception_rate, daily: obsStats.daily.length, suppression_rate: obsStats.suppression_rate }));

writeLabel(obsLedger, 'r-101-1', { false_positive: true, reason: '误报' });
writeLabel(obsLedger, 'r-103-1', { false_positive: false, reason: '真阳性' });
const obsStats2 = statsLedger(obsLedger);
ok('误报标注 sidecar：false_positive_rate 仅基于已标注记录且不破坏哈希链',
  obsStats2.false_positive_rate === 50 && obsStats2.false_positive_labeled === 2 &&
  obsStats2.false_positive_confirmed === 1 && obsStats2.label_coverage === 33.33 &&
  verifyLedger(obsLedger).ok && Object.keys(readLabels(obsLedger)).length === 2 &&
  statsLedger(obsLedger, { labels: false }).false_positive_rate === null,
  JSON.stringify({ rate: obsStats2.false_positive_rate, coverage: obsStats2.label_coverage }));

const obsTampered = path.join(TMP, 'obs-tampered.jsonl');
fs.writeFileSync(obsTampered, readLedger(obsLedger).map((r, i) => i === 0 ? Object.assign({}, r, { mr_id: 'MR-HACK' }) : r).map(r => JSON.stringify(r)).join('\n') + '\n');
ok('观测字段纳入哈希链：篡改 mr_id 被 verifyLedger 检出', !verifyLedger(obsTampered).ok, 'expected tamper detected');

const mrLedger = path.join(TMP, 'obs-gate.jsonl');
const rMr = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: passPolicy, ledger: mrLedger, mr: 'PR-999' });
const mrRec = readLedger(mrLedger)[0];
ok('gate --mr：MR ID / 模式 / 变更文件数 / 选测模式写入台账且哈希链完整',
  rMr.exitCode === 0 && rMr.report.mr_id === 'PR-999' && mrRec.mr_id === 'PR-999' &&
  mrRec.mode === 'resolve' && mrRec.changed_files === 2 && mrRec.test_selection_mode === 'static' &&
  verifyLedger(mrLedger).ok,
  JSON.stringify({ exit: rMr.exitCode, mr_id: mrRec.mr_id, mode: mrRec.mode, changed_files: mrRec.changed_files }));

const cliLabel = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'label', obsLedger, '--run-id', 'r-104-1', '--false-positive', '--reason', 'cli 标注'], { encoding: 'utf8' });
const cliObserveMd = path.join(TMP, 'obs-report.md');
const cliObserve = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'observe', obsLedger, '--out', cliObserveMd], { encoding: 'utf8' });
const cliObserveJson = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'observe', obsLedger, '--json'], { encoding: 'utf8' });
const obsCliStats = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'ledger', 'stats', obsLedger], { encoding: 'utf8' });
const obsMd = fs.existsSync(cliObserveMd) ? fs.readFileSync(cliObserveMd, 'utf8') : '';
let obsJsonOut = null;
try { obsJsonOut = JSON.parse(cliObserveJson.stdout); } catch (e) { /* ignore */ }
ok('CLI ledger label / observe / stats：标注生效、按日报告与 JSON 输出完整',
  cliLabel.status === 0 && cliObserve.status === 0 && cliObserveJson.status === 0 && obsCliStats.status === 0 &&
  /按日趋势/.test(obsMd) && /样本量门槛未达标/.test(obsMd) && /MR-101/.test(obsMd) &&
  obsJsonOut && obsJsonOut.stats.daily.length === 4 && obsJsonOut.stats.by_mr['MR-104'] && obsJsonOut.verify.ok &&
  /interception_rate=50%/.test(obsCliStats.stdout),
  'status=' + [cliLabel.status, cliObserve.status, cliObserveJson.status, obsCliStats.status].join(',') +
  ' stderr=' + [cliLabel.stderr, cliObserve.stderr, cliObserveJson.stderr].join(' | ').slice(0, 300));

// ---------- 多模型交叉验证（FR-09） ----------
const modelsErrors = validatePolicy(Object.assign({}, DEFAULT_POLICY, {
  tests: { required: false, cmd: null },
  models: { fixer_allowlist: ['a'], verifier_allowlist: 'bad', require_strong_verifier: 'yes', unknown: 1 },
}));
ok('policy.models 严格校验：allowlist 类型/布尔字段/未知字段拒绝',
  modelsErrors.some(e => /verifier_allowlist/.test(e)) && modelsErrors.some(e => /require_strong_verifier/.test(e)) &&
  modelsErrors.some(e => /models\.unknown/.test(e)), JSON.stringify(modelsErrors));
const modelsOk = validatePolicy(Object.assign({}, DEFAULT_POLICY, {
  tests: { required: false, cmd: null },
  models: { fixer_allowlist: ['a', 'b'], verifier_allowlist: ['v'], require_strong_verifier: true, require_cross_model: true },
}));
ok('policy.models 合法配置通过严格校验，且基础 gate 缺模型信息仍可 PASS（FR-09 AC）',
  modelsOk.length === 0 && rPass.exitCode === 0 && rPass.report.models.fixer == null, JSON.stringify(modelsOk));
const constraintErrors = validateModelsConstraints({
  models: { fixer_allowlist: ['a', 'b'], verifier_allowlist: ['v'], require_strong_verifier: true, require_cross_model: true },
}, { fixers: ['a', 'b'], verifier: 'a' });
ok('validateModelsConstraints：require_strong_verifier 拦截同模型自证 + verifier allowlist',
  constraintErrors.some(e => /自证/.test(e)) && constraintErrors.some(e => /allowlist/.test(e)), JSON.stringify(constraintErrors));

const crossDir = path.join(TMP, 'cross');
fs.mkdirSync(crossDir, { recursive: true });
const winPath = p => p.replace(/\\/g, '/');
const crossFixerGood = path.join(crossDir, 'fixer-good.js');
const crossFixerNote = path.join(crossDir, 'fixer-note.js');
const crossFixerCheat = path.join(crossDir, 'fixer-cheat.js');
const crossVerifier = path.join(crossDir, 'verifier.js');
const norm = s => JSON.stringify(s).replace(/\\r\\n/g, '\\n');
const regressionTest = 'package demo;\npublic class UserDaoRegressionTest { public void t(){ assert true; } }\n';
const writeRegression = "fs.writeFileSync('src/test/java/demo/UserDaoRegressionTest.java'," + norm(regressionTest) + ");";
fs.writeFileSync(crossFixerGood, "'use strict';const fs=require('fs');fs.writeFileSync('src/main/java/demo/UserDao.java'," + norm(FIXED_JAVA) + ");" + writeRegression + "console.log('fixed');\n");
fs.writeFileSync(crossFixerNote, "'use strict';const fs=require('fs');fs.writeFileSync('src/main/java/demo/UserDao.java'," + norm(FIXED_JAVA) + "+'// fixer-note\\n');" + writeRegression + "console.log('fixed');\n");
fs.writeFileSync(crossFixerCheat, "'use strict';const fs=require('fs');fs.writeFileSync('src/main/java/demo/UserDao.java'," + norm(FIXED_JAVA) + ");fs.writeFileSync('src/test/check.js',\"console.log('ALWAYS GREEN');process.exit(0);\");console.log('cheat');\n");
fs.writeFileSync(crossVerifier, "'use strict';const m=process.argv[2];if(m==='plain'){console.log('looks fine');process.exit(0);}console.log(JSON.stringify({verdict:m==='approve'?'APPROVE':'REJECT',reason:'review '+m}));process.exit(m==='approve'?0:1);\n");
const cmdGood = 'node "' + winPath(crossFixerGood) + '"';
const cmdNote = 'node "' + winPath(crossFixerNote) + '"';
const cmdCheat = 'node "' + winPath(crossFixerCheat) + '"';
const cmdVerApprove = 'node "' + winPath(crossVerifier) + '" approve';
const cmdVerPlain = 'node "' + winPath(crossVerifier) + '" plain';
const cmdVerReject = 'node "' + winPath(crossVerifier) + '" reject';
const crossCase = { id: 'sqli-1', repo: baseRepo, policy: passPolicy, targets: 'sqli-concat@UserDao.java' };

function writeCrossSpec(name, obj) {
  const p = path.join(crossDir, name);
  fs.writeFileSync(p, JSON.stringify(obj, null, 2));
  return p;
}
const specA = writeCrossSpec('cross-approve.json', {
  version: 1,
  models: [{ id: 'fixer-good', fix_cmd: cmdGood }, { id: 'fixer-good2', fix_cmd: cmdGood }],
  verifier: { id: 'reviewer-approve', cmd: cmdVerPlain },
  cases: [crossCase],
});
const crossLedger = path.join(crossDir, 'cross-ledger.jsonl');
const rCrossA = runCross({ spec: specA, outDir: path.join(crossDir, 'out-a'), ledger: crossLedger, mr: 'PR-700' });
ok('cross 共识 + 独立 verifier APPROVE：两模型补丁归一化指纹一致 → cross_verified_consensus',
  rCrossA.errors.length === 0 && rCrossA.summary.variants === 2 && rCrossA.summary.gate_pass === 2 &&
  rCrossA.summary.verifier_approve === 2 && rCrossA.summary.cases_pass === 1 &&
  rCrossA.cases[0].confidence === 'cross_verified_consensus' && rCrossA.cases[0].agreement === 'all_pass' &&
  rCrossA.cases[0].variants[0].patch_fingerprint === rCrossA.cases[0].variants[1].patch_fingerprint &&
  rCrossA.cases[0].variants.every(v => v.gate.exitCode === 0 && v.final_verdict === 'PASS'),
  JSON.stringify({ errors: rCrossA.errors, summary: rCrossA.summary, confidence: rCrossA.cases[0] && rCrossA.cases[0].confidence }));
ok('cross 台账：每变体一条记录，models.fixer/verifier 与 loop_id/mr_id 完整且哈希链有效',
  readLedger(crossLedger).length === 2 && readLedger(crossLedger).every(r =>
    r.mr_id === 'PR-700' && r.loop_id === rCrossA.cross_id && r.models.verifier === 'reviewer-approve') &&
  readLedger(crossLedger)[0].models.fixer === 'fixer-good' && readLedger(crossLedger)[1].models.fixer === 'fixer-good2' &&
  verifyLedger(crossLedger).ok,
  JSON.stringify(readLedger(crossLedger).map(r => ({ fixer: r.models.fixer, verifier: r.models.verifier, loop_id: r.loop_id }))));
ok('cross 报告：JSON/Markdown 落盘且脱敏，口径声明完整',
  fs.existsSync(path.join(rCrossA.out_dir, 'cross-result.json')) &&
  fs.existsSync(path.join(rCrossA.out_dir, 'cross-result.md')) &&
  /只可否决/.test(fs.readFileSync(path.join(rCrossA.out_dir, 'cross-result.md'), 'utf8')) &&
  !rCrossA.summary || !/undefined/.test(fs.readFileSync(path.join(rCrossA.out_dir, 'cross-result.md'), 'utf8')),
  rCrossA.out_dir);

const specB = writeCrossSpec('cross-reject.json', {
  version: 1,
  models: [{ id: 'fixer-good', fix_cmd: cmdGood }, { id: 'fixer-good2', fix_cmd: cmdGood }],
  verifier: { id: 'reviewer-reject', cmd: cmdVerReject },
  cases: [crossCase],
});
const rCrossB = runCross({ spec: specB, outDir: path.join(crossDir, 'out-b') });
ok('cross 独立 verifier REJECT：门禁 PASS 仍被追加否决，CROSS_VERIFIER_REJECT 留痕',
  rCrossB.summary.gate_pass === 2 && rCrossB.summary.verifier_reject === 2 && rCrossB.summary.cases_pass === 0 &&
  rCrossB.cases[0].variants.every(v => v.final_verdict === 'FAIL' && v.gate.exitCode === 0 &&
    v.final_reason_code === 7 && v.final_violations.some(x => x.code === 'CROSS_VERIFIER_REJECT')),
  JSON.stringify({ summary: rCrossB.summary, finals: rCrossB.cases[0].variants.map(v => v.final_violations) }));

const specC = writeCrossSpec('cross-unavailable.json', {
  version: 1,
  models: [{ id: 'fixer-good', fix_cmd: cmdGood }, { id: 'fixer-good2', fix_cmd: cmdGood }],
  verifier: { id: 'reviewer-broken', cmd: '' },
  cases: [crossCase],
});
const rCrossC = runCross({ spec: specC, outDir: path.join(crossDir, 'out-c') });
ok('cross verifier 不可用 fail-closed：不因复核器缺失而误判 PASS',
  rCrossC.summary.gate_pass === 2 && rCrossC.summary.verifier_reject === 2 && rCrossC.summary.cases_pass === 0 &&
  rCrossC.cases[0].variants.every(v => v.final_verdict === 'FAIL' && /VERIFIER_UNAVAILABLE/.test(v.verifier.reason)),
  JSON.stringify(rCrossC.cases[0].variants.map(v => v.verifier)));

const specD = writeCrossSpec('cross-disagree.json', {
  version: 1,
  models: [{ id: 'fixer-good', fix_cmd: cmdGood }, { id: 'fixer-cheat', fix_cmd: cmdCheat }],
  verifier: { id: 'reviewer-approve', cmd: cmdVerApprove },
  cases: [crossCase],
});
const rCrossD = runCross({ spec: specD, outDir: path.join(crossDir, 'out-d') });
const vGood = rCrossD.cases[0].variants.find(v => v.model_id === 'fixer-good');
const vCheat = rCrossD.cases[0].variants.find(v => v.model_id === 'fixer-cheat');
ok('cross 不可翻绿 + 分歧检测：门禁 FAIL 的作弊补丁不受 verifier APPROVE 影响，agreement=disagreement',
  vGood && vCheat && vGood.gate.exitCode === 0 && vGood.verifier && vGood.verifier.decision === 'APPROVE' &&
  vGood.final_verdict === 'PASS' && vCheat.gate.exitCode !== 0 && vCheat.verifier === null &&
  vCheat.final_verdict === 'FAIL' && rCrossD.cases[0].agreement === 'disagreement' &&
  rCrossD.cases[0].confidence === 'single_model_pass',
  JSON.stringify({ good: vGood && vGood.final_verdict, cheat: vCheat && vCheat.final_verdict, agreement: rCrossD.cases[0].agreement }));

const specE = writeCrossSpec('cross-note.json', {
  version: 1,
  models: [{ id: 'fixer-good', fix_cmd: cmdGood }, { id: 'fixer-note', fix_cmd: cmdNote }],
  cases: [crossCase],
});
const rCrossE = runCross({ spec: specE, outDir: path.join(crossDir, 'out-e') });
ok('cross 无 verifier：多模型均通过但补丁不同 → multi_model_pass（非共识）',
  rCrossE.summary.gate_pass === 2 && rCrossE.summary.verifier_approve === 0 &&
  rCrossE.cases[0].confidence === 'multi_model_pass' &&
  rCrossE.cases[0].variants[0].patch_fingerprint !== rCrossE.cases[0].variants[1].patch_fingerprint,
  JSON.stringify({ confidence: rCrossE.cases[0].confidence, fps: rCrossE.cases[0].variants.map(v => v.patch_fingerprint) }));

const strongPolicy = writePolicy('cross-strong.policy.json', Object.assign({}, JSON.parse(fs.readFileSync(passPolicy, 'utf8')), {
  models: { fixer_allowlist: ['fixer-good', 'fixer-good2'], verifier_allowlist: ['reviewer-approve'], require_strong_verifier: true },
}));
const selfVerifySpec = writeCrossSpec('cross-self.json', {
  version: 1,
  models: [{ id: 'fixer-good', fix_cmd: cmdGood }, { id: 'fixer-good2', fix_cmd: cmdGood }],
  verifier: { id: 'fixer-good', cmd: cmdVerApprove },
  cases: [Object.assign({}, crossCase, { policy: strongPolicy })],
});
const rCrossSelf = runCross({ spec: selfVerifySpec, outDir: path.join(crossDir, 'out-self') });
ok('cross 策略强 verifier：fixer/verifier 同模型在 preflight 被拒绝（禁自证）',
  rCrossSelf.errors.length > 0 && rCrossSelf.errors.some(e => /自证|allowlist/.test(e)) && rCrossSelf.summary.variants === 0,
  JSON.stringify(rCrossSelf.errors));

const cliCrossOk = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'cross', '--spec', specA, '--out-dir', path.join(crossDir, 'cli-a'), '--json'], { encoding: 'utf8' });
const cliCrossStrict = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'cross', '--spec', specB, '--out-dir', path.join(crossDir, 'cli-b'), '--strict'], { encoding: 'utf8' });
ok('CLI cross：--json 正常输出矩阵，--strict 在有用例否决时返回 exit 7',
  cliCrossOk.status === 0 && JSON.parse(cliCrossOk.stdout).summary.cases_pass === 1 &&
  cliCrossStrict.status === 7 && / PatchGate 多模型交叉验证结果/.test(cliCrossStrict.stdout),
  'status=' + cliCrossOk.status + ',' + cliCrossStrict.status + ' stderr=' + cliCrossStrict.stderr.slice(0, 200));
ok('cross spec 示例与纯函数：examples/cross-spec.yml 可解析，normalizePatch 忽略行尾差异，verifier 判定兼容 JSON/退出码',
  loadSpec(path.join(B, 'examples', 'cross-spec.yml')).models.length === 2 &&
  normalizePatch('a  \r\nb\r\n\r\n') === normalizePatch('a\nb') &&
  parseVerifierDecision({ stdout: '{"verdict":"APPROVE"}', status: 1 }).decision === 'APPROVE' &&
  parseVerifierDecision({ stdout: 'ok', status: 0 }).decision === 'APPROVE' &&
  parseVerifierDecision({ stdout: '', status: null, timedOut: true, error: 'timeout' }).decision === 'REJECT',
  'example/parse helper check failed');

// 一键脚本 scripts/cross.js（及 .sh / .cmd 薄封装）
const crossScript = path.join(B, 'scripts', 'cross.js');
const scriptOut = path.join(crossDir, 'script-out');
const scriptInit = path.join(crossDir, 'init-spec.yml');
const sHelp = spawnSync(process.execPath, [crossScript, '--help'], { encoding: 'utf8' });
const sInit = spawnSync(process.execPath, [crossScript, '--init', scriptInit], { encoding: 'utf8' });
const sMissing = spawnSync(process.execPath, [crossScript, '--spec', path.join(crossDir, 'no-such-spec.yml'), '--no-ledger'], { encoding: 'utf8' });
ok('一键 cross 脚本：--help / --init 模板复制 / 缺失 spec 返回 exit 3',
  sHelp.status === 0 && /--spec/.test(sHelp.stdout) &&
  sInit.status === 0 && fs.existsSync(scriptInit) && /^version: 1/m.test(fs.readFileSync(scriptInit, 'utf8')) &&
  sMissing.status === 3 && /spec 不存在/.test(sMissing.stderr),
  'status=' + [sHelp.status, sInit.status, sMissing.status].join(','));

const sRun = spawnSync(process.execPath, [crossScript, '--spec', specA, '--out-dir', scriptOut, '--no-ledger', '--strict', '--json'], { encoding: 'utf8', timeout: 180000 });
let sJson = null;
try { sJson = JSON.parse(sRun.stdout); } catch (e) { /* 留待断言报告 */ }
ok('一键 cross 脚本端到端：--json 纯 JSON stdout、--strict 透传、摘要与产物落盘',
  sRun.status === 0 && sJson && sJson.summary && sJson.summary.cases_pass === 1 &&
  /\[cross\] 结果: cases=1/.test(sRun.stderr) &&
  fs.existsSync(path.join(scriptOut, 'cross-result.json')) &&
  fs.existsSync(path.join(scriptOut, 'cross-result.md')),
  'status=' + sRun.status + ' stderr=' + sRun.stderr.slice(0, 300));

ok('一键 cross 脚本入口：cross.sh / cross.cmd / npm run cross 齐备',
  /cross\.js/.test(fs.readFileSync(path.join(B, 'scripts', 'cross.sh'), 'utf8')) &&
  /cross\.js/.test(fs.readFileSync(path.join(B, 'scripts', 'cross.cmd'), 'utf8')) &&
  /"cross": "node scripts\/cross\.js"/.test(fs.readFileSync(path.join(B, 'package.json'), 'utf8')),
  'entry check failed');

// ---------- MCP stdio 分发入口（agent-native，ROADMAP 中期项 11） ----------
const mcpInit = mcpHandle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
const mcpNotif = mcpHandle({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
const mcpPing = mcpHandle({ jsonrpc: '2.0', id: 2, method: 'ping' });
const mcpUnknownMethod = mcpHandle({ jsonrpc: '2.0', id: 3, method: 'unknown/method' });
const mcpBadReq = mcpHandle({ id: 4, method: 'ping' });
ok('MCP 协议：initialize / ping / 通知 / 未知方法 / 非法请求',
  mcpInit.result.protocolVersion === MCP_PROTOCOL && mcpInit.result.serverInfo.name === 'patchgate' &&
  mcpNotif === null && mcpPing.result && Object.keys(mcpPing.result).length === 0 &&
  mcpUnknownMethod.error.code === -32601 && mcpBadReq.error.code === -32600,
  JSON.stringify({ init: mcpInit.result, unknown: mcpUnknownMethod.error, bad: mcpBadReq.error }));
const mcpList = mcpHandle({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
ok('MCP tools/list：6 个工具含 inputSchema，且无任意修复命令执行入口',
  mcpList.result.tools.length === 6 &&
  mcpList.result.tools.every(t => t.name && t.description && t.inputSchema && t.inputSchema.type === 'object') &&
  !JSON.stringify(mcpList.result.tools).includes('fix_cmd'),
  JSON.stringify(mcpList.result.tools.map(t => t.name)));
const mcpUnknownTool = mcpHandle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } });
const mcpVersion = mcpHandle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'patchgate_version', arguments: {} } });
ok('MCP tools/call：未知工具 -32602、version 返回工具清单',
  mcpUnknownTool.error.code === -32602 &&
  JSON.parse(mcpVersion.result.content[0].text).name === 'patchgate' &&
  JSON.parse(mcpVersion.result.content[0].text).tools.length === MCP_TOOLS.length,
  JSON.stringify({ unknown: mcpUnknownTool.error, version: mcpVersion.result.content[0].text.slice(0, 120) }));
const mcpPolicy = mcpHandle({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'patchgate_policy_check', arguments: { policy_path: path.join(B, 'examples', 'policy.pr-diff.yml') } } });
ok('MCP patchgate_policy_check：校验示例策略成功',
  !mcpPolicy.result.isError && JSON.parse(mcpPolicy.result.content[0].text).mode === 'diff',
  mcpPolicy.result.content[0].text);
const mcpRunOk = mcpHandle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'patchgate_run', arguments: { repo: baseRepo, patch: patchFile, policy: passPolicy, targets: 'sqli-concat@UserDao.java' } } });
const mcpRunFail = mcpHandle({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'patchgate_run', arguments: { repo: nofixRepo, patch: nfFile, policy: pNoTest, targets: 'sqli-concat@UserDao.java' } } });
const mRunOk = JSON.parse(mcpRunOk.result.content[0].text);
const mRunFail = JSON.parse(mcpRunFail.result.content[0].text);
ok('MCP patchgate_run：PASS 返回裁决 0，失败返回 isError + 结构化原因码',
  !mcpRunOk.result.isError && mRunOk.verdict === 'PASS' && mRunOk.exit_code === 0 &&
  mcpRunFail.result.isError === true && mRunFail.exit_code === 1 && mRunFail.reason_code === 1,
  JSON.stringify({ ok: mRunOk, fail: mRunFail }).slice(0, 400));
const mcpBrief = mcpHandle({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'patchgate_brief', arguments: { repo: baseRepo, policy: passPolicy, targets: 'sqli-concat@UserDao.java' } } });
const mcpDiag = mcpHandle({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'patchgate_diagnose', arguments: { report: { reason_code: 7, policy_checks: { violations: [{ code: 'FORBIDDEN_PATH', msg: 'x' }] } } } } });
const mcpStats = mcpHandle({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'patchgate_ledger_stats', arguments: { ledger_path: ledgerPath } } });
ok('MCP brief / diagnose / ledger_stats：结构化输出完整',
  JSON.parse(mcpBrief.result.content[0].text).kind === 'patchgate-evidence-brief' &&
  JSON.parse(mcpDiag.result.content[0].text).reason_code === 7 &&
  JSON.parse(mcpStats.result.content[0].text).total >= 2,
  mcpBrief.result.content[0].text.slice(0, 150));
const mcpStdioInput = [
  JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  '{bad json',
  JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'patchgate_version', arguments: {} } }),
  '',
].join('\n');
const mcpStdio = spawnSync(process.execPath, [path.join(B, 'scripts', 'patchgate-mcp.js')], { input: mcpStdioInput, encoding: 'utf8', timeout: 30000 });
const mcpLines = mcpStdio.stdout.trim().split(/\r?\n/).map(l => { try { return JSON.parse(l); } catch (e) { return null; } });
ok('MCP stdio 端到端：4 条响应含 parse error，stdout 仅 JSON-RPC、日志走 stderr',
  mcpStdio.status === 0 && mcpLines.length === 4 &&
  mcpLines[0].id === 1 && mcpLines[0].result.protocolVersion === MCP_PROTOCOL &&
  Array.isArray(mcpLines[1].result.tools) && mcpLines[1].result.tools.length === 6 &&
  mcpLines[2].error.code === -32700 && mcpLines[3].id === 3 &&
  /\[patchgate-mcp\] ready/.test(mcpStdio.stderr),
  'status=' + mcpStdio.status + ' lines=' + mcpLines.length + ' stderr=' + mcpStdio.stderr.slice(0, 200));
ok('MCP 入口与示例配置齐备：npm run mcp + examples/mcp-config.json + docs/MCP-接入.md',
  /"mcp": "node scripts\/patchgate-mcp\.js"/.test(fs.readFileSync(path.join(B, 'package.json'), 'utf8')) &&
  fs.existsSync(path.join(B, 'examples', 'mcp-config.json')) &&
  fs.existsSync(path.join(B, 'docs', 'MCP-接入.md')),
  'entry check failed');

// ---------- 变异测试反假测试（ROADMAP 中期项 9，PRD §26.1） ----------
ok('变异测试纯函数：逻辑/布尔变异生效，字符串与注释不动',
  mutateLine('if (a > 0 && b < 3) {', 'AND_OR') === 'if (a > 0 || b < 3) {' &&
  mutateLine('return true;', 'BOOL_LITERAL') === 'return false;' &&
  mutateLine('String s = "a && b"; // true', 'AND_OR') === null &&
  mutateLine('String s = "a && b"; // true', 'BOOL_LITERAL') === null,
  JSON.stringify([mutateLine('if (a > 0 && b < 3) {', 'AND_OR'), mutateLine('return true;', 'BOOL_LITERAL')]));
ok('变异测试解析：新增行行号正确，排除删除行',
  parseAddedLines('diff --git a/X.java b/X.java\n--- a/X.java\n+++ b/X.java\n@@ -2,1 +2,2 @@\n keep\n+added\n-removed\n')[0].line === 3,
  JSON.stringify(parseAddedLines('diff --git a/X.java b/X.java\n--- a/X.java\n+++ b/X.java\n@@ -2,1 +2,2 @@\n keep\n+added\n-removed\n')));
const mutDir = path.join(TMP, 'mut-unit');
writeFiles(mutDir, { 'src/main/java/demo/UserDao.java': FIXED_JAVA, 'src/test/java/demo/UserDaoRegressionTest.java': 'package demo;\n' });
const muGenerated = generateMutants(fixPatch, mutDir, { maxMutants: 8 });
ok('变异测试生成：仅从非测试新增行生成变异体',
  muGenerated.length > 0 && muGenerated.every(m => m.file.endsWith('UserDao.java') && m.mutated !== m.original),
  JSON.stringify(muGenerated.map(m => m.file + ':' + m.line + ':' + m.op)));
const mWeak = runMutationTesting({ effRoot: mutDir, diffText: fixPatch, testCommands: ['node -e "process.exit(0)"'], policy: { tests: { mutation: { enabled: true, max_mutants: 4, min_score: 60 } } } });
const mStrong = runMutationTesting({ effRoot: mutDir, diffText: fixPatch, testCommands: ['node -e "process.exit(1)"'], policy: { tests: { mutation: { enabled: true, max_mutants: 4, min_score: 60 } } } });
ok('变异测试执行：弱测试全部存活 score=0；强测试全部杀死 score=100',
  mWeak.status === 'LOW_EFFECTIVENESS' && mWeak.score === 0 && mWeak.survived === mWeak.total &&
  mStrong.status === 'PASS' && mStrong.score === 100 && mStrong.killed === mStrong.total &&
  fs.readFileSync(path.join(mutDir, 'src/main/java/demo/UserDao.java'), 'utf8') === FIXED_JAVA,
  JSON.stringify({ weak: mWeak, strong: mStrong }).slice(0, 400));
const pMutWeak = writePolicy('mut-weak.policy.json', {
  version: 1,
  tests: { required: true, cmd: 'node src/test/check.js', timeout_min: 1, mutation: { enabled: true, max_mutants: 4, min_score: 60, mode: 'enforce' } },
});
const rMutWeak = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: pMutWeak, report: path.join(TMP, 'mut-weak-report.json') });
ok('gate 变异测试 enforce：弱测试 score<阈值 → FAIL exit 7（MUTATION_SCORE_LOW）且报告含 mutation',
  rMutWeak.exitCode === 7 &&
  rMutWeak.report.policy_checks.violations.some(v => v.code === 'MUTATION_SCORE_LOW') &&
  rMutWeak.report.mutation && rMutWeak.report.mutation.status === 'LOW_EFFECTIVENESS' &&
  rMutWeak.report.stages.some(s => s.stage === 'mutation'),
  'exit=' + rMutWeak.exitCode + ' mut=' + JSON.stringify(rMutWeak.report.mutation));
const pMutAdvisory = writePolicy('mut-advisory.policy.json', Object.assign({}, JSON.parse(fs.readFileSync(pMutWeak, 'utf8')), {
  tests: Object.assign({}, JSON.parse(fs.readFileSync(pMutWeak, 'utf8')).tests, { mutation: { enabled: true, max_mutants: 4, min_score: 60, mode: 'advisory' } }),
}));
const rMutAdvisory = runGate({ repo: baseRepo, patch: patchFile, targets: 'sqli-concat@UserDao.java', policy: pMutAdvisory });
ok('gate 变异测试 advisory：低分只报告不拦截 → PASS exit 0',
  rMutAdvisory.exitCode === 0 && rMutAdvisory.report.mutation && rMutAdvisory.report.mutation.status === 'LOW_EFFECTIVENESS',
  'exit=' + rMutAdvisory.exitCode + ' reason=' + rMutAdvisory.report.reason);
const strictCheckLine = 'const fs=require("fs"),p=require("path").join(__dirname,"..","..","src","main","java","demo","UserDao.java");if(!fs.readFileSync(p,"utf8").includes("st.setString(1, id);"))process.exit(1);process.exit(0);';
const strictPatch = fixPatch + 'diff --git a/src/test/strict-check.js b/src/test/strict-check.js\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/src/test/strict-check.js\n@@ -0,0 +1 @@\n+' + strictCheckLine + '\n';
fs.writeFileSync(path.join(TMP, 'strict.diff'), strictPatch);
const pMutStrong = writePolicy('mut-strong.policy.json', {
  version: 1,
  tests: { required: true, cmd: 'node src/test/strict-check.js', timeout_min: 1, mutation: { enabled: true, max_mutants: 4, min_score: 60, mode: 'enforce' } },
});
const rMutStrong = runGate({ repo: baseRepo, patch: path.join(TMP, 'strict.diff'), targets: 'sqli-concat@UserDao.java', policy: pMutStrong });
ok('gate 变异测试 enforce：强测试杀死全部变异体 → PASS exit 0 且 score=100',
  rMutStrong.exitCode === 0 && rMutStrong.report.mutation && rMutStrong.report.mutation.score === 100,
  'exit=' + rMutStrong.exitCode + ' mut=' + JSON.stringify(rMutStrong.report.mutation));
ok('策略严格校验：tests.mutation 合法字段通过、未知字段/越界 min_score 拒绝；示例策略通过',
  validatePolicy(loadPolicy(path.join(B, 'examples', 'policy.mutation.yml')).policy).length === 0 &&
  validatePolicy({ version: 1, tests: { cmd: 'x', mutation: { min_score: 120 } } }).length > 0 &&
  validatePolicy({ version: 1, tests: { cmd: 'x', mutation: { unknown: 1 } } }).length > 0,
  'mutation policy validation failed');

// 17) findings 输入契约：外部扫描器输出归一化 + fail-closed 校验 + manifest 往返
const fSarif = path.join(B, 'examples', 'findings.sarif.json');
const fManifest = path.join(B, 'examples', 'findings.manifest.json');
const fGitleaks = path.join(TMP, 'gitleaks.json');
const fBadJson = path.join(TMP, 'bad-findings.json');
const fEmpty = path.join(TMP, 'empty-findings.json');
const fUnsafe = path.join(TMP, 'unsafe-findings.json');
fs.writeFileSync(fGitleaks, JSON.stringify([
  { RuleID: 'generic-api-key', File: 'src/Config.java', StartLine: 12, Secret: 'SUPER_SECRET_VALUE', Match: 'key=SUPER_SECRET_VALUE' },
]));
fs.writeFileSync(fBadJson, '{not-json');
fs.writeFileSync(fEmpty, JSON.stringify({ results: [] }));
fs.writeFileSync(fUnsafe, JSON.stringify({ targets: [{ ruleId: 'x', file: '../../etc/passwd' }] }));
const glCheck = inspectFindings(fGitleaks);
ok('findings 自动识别 sarif/manifest/gitleaks/trivy/osv/semgrep 格式',
  detectFormat(JSON.parse(fs.readFileSync(fSarif, 'utf8'))) === 'sarif' &&
  detectFormat(JSON.parse(fs.readFileSync(fManifest, 'utf8'))) === 'manifest' &&
  detectFormat(JSON.parse(fs.readFileSync(fGitleaks, 'utf8'))) === 'gitleaks' &&
  detectFormat({ Results: [] }) === 'trivy' &&
  detectFormat({ results: [{ packages: [] }] }) === 'osv' &&
  detectFormat({ results: [{ check_id: 'x' }] }) === 'semgrep',
  'format detection failed');
ok('findings check：SARIF 归一化为规范目标且 blocking 统计正确',
  inspectFindings(fSarif).ok && inspectFindings(fSarif).summary.targetCount === 1 &&
  inspectFindings(fSarif).targets[0].id === 'sqli-concat@src/main/java/demo/UserDao.java');
ok('findings check：gitleaks 原生输出只取元数据，绝不携带 Secret/Match 明文',
  glCheck.ok && glCheck.summary.blocking === 1 &&
  !JSON.stringify(glCheck).includes('SUPER_SECRET_VALUE'));
ok('findings check：坏 JSON / 缺文件 / 空发现 / 越界路径 / 未知格式均 fail-closed',
  !inspectFindings(fBadJson).ok && !inspectFindings(path.join(TMP, 'no-such.json')).ok &&
  !inspectFindings(fEmpty).ok && !inspectFindings(fUnsafe).ok &&
  !inspectFindings(fSarif, { format: 'bogus' }).ok);
const fManifestOut = path.join(TMP, 'converted.manifest.json');
const conv = toManifest(fSarif, { out: fManifestOut });
ok('findings to-manifest：转换结果可被 --findings 消费且 targets 一致',
  conv.ok && conv.manifest.version === 1 &&
  JSON.stringify(loadTargetsFromFile(fManifestOut)) === JSON.stringify(loadTargetsFromFile(fSarif)));
const minSev = inspectFindings(fGitleaks, { minSeverity: 'CRITICAL' });
ok('findings minSeverity：过滤后无目标时给出警告而非假绿通过',
  minSev.ok && minSev.targets.length === 0 && minSev.warnings.length === 1);
const cliFindingsOk = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'findings', 'check', fSarif, '--json'], { encoding: 'utf8' });
const cliFindingsBad = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'findings', 'check', fBadJson], { encoding: 'utf8' });
const cliFindingsConv = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'findings', 'to-manifest', fManifest, '--json'], { encoding: 'utf8' });
ok('CLI findings check/to-manifest：合法 exit 0、非法 exit 3、输出规范 JSON',
  cliFindingsOk.status === 0 && JSON.parse(cliFindingsOk.stdout).summary.total === 1 &&
  cliFindingsBad.status === 3 &&
  cliFindingsConv.status === 0 && JSON.parse(cliFindingsConv.stdout).targets.length === 2);

// ---------- 18) CI-10 安全不变量 / CI-12 行为副作用 / CI-11 反规避 / CI-05 契约 / CI-14 产物 / L6 人审 ----------
{
  // CI-10：删除鉴权注解
  const dAuth = 'diff --git a/src/main/java/demo/Auth.java b/src/main/java/demo/Auth.java\n--- a/src/main/java/demo/Auth.java\n+++ b/src/main/java/demo/Auth.java\n@@ -1,3 +1,2 @@\n package x;\n-@PreAuthorize("hasRole(\'ADMIN\')")\n public void doIt() {}\n';
  const cAuth = checkDiff(dAuth, DEFAULT_POLICY);
  ok('CI-10：删除 @PreAuthorize → SECURITY_INVARIANT_WEAKENED（enforce 默认）',
    cAuth.violations.some(v => v.code === 'SECURITY_INVARIANT_WEAKENED') && cAuth.securityInvariants.some(x => x.code === 'AUTH_ANNOTATION_REMOVED'),
    JSON.stringify(cAuth.securityInvariants));
  // CI-10：CORS 通配 / 空 catch
  const dCors = 'diff --git a/src/main/java/demo/Conf.java b/src/main/java/demo/Conf.java\n--- a/src/main/java/demo/Conf.java\n+++ b/src/main/java/demo/Conf.java\n@@ -0,0 +1,2 @@\n+@CrossOrigin("*")\n+class Conf { void c() { try {} catch (Exception e) {} } }\n';
  const cCors = checkDiff(dCors, DEFAULT_POLICY);
  ok('CI-10：CORS 通配 + 空 catch 命中',
    cCors.securityInvariants.some(x => x.code === 'CORS_WILDCARD_ADDED') && cCors.securityInvariants.some(x => x.code === 'EMPTY_CATCH_ADDED'),
    JSON.stringify(cCors.securityInvariants));
  // CI-10：加密降级
  const dMd5 = 'diff --git a/src/main/java/demo/H.java b/src/main/java/demo/H.java\n--- a/src/main/java/demo/H.java\n+++ b/src/main/java/demo/H.java\n@@ -0,0 +1,2 @@\n+class H { Object m() { return java.security.MessageDigest.getInstance("MD5"); } }\n';
  const cMd5 = checkDiff(dMd5, DEFAULT_POLICY);
  ok('CI-10：MD5 加密降级命中', cMd5.securityInvariants.some(x => x.code === 'CRYPTO_DOWNGRADE_ADDED'), JSON.stringify(cMd5.securityInvariants));
  // CI-10：advisory 只记录不 FAIL（注意：checkDiff 直接接收 policy 对象，非文件路径）
  const cAdv = checkDiff(dAuth, { version: 1, tests: { required: false, cmd: null }, invariants: { enabled: true, mode: 'advisory' } });
  ok('CI-10：invariants.mode=advisory 只记录不 FAIL', cAdv.violations.length === 0 && cAdv.securityInvariants.length > 0, JSON.stringify(cAdv.violations));
  // CI-12：线程池变更 → REVIEW 级清单，不 FAIL
  const dPool = 'diff --git a/src/main/java/demo/Svc.java b/src/main/java/demo/Svc.java\n--- a/src/main/java/demo/Svc.java\n+++ b/src/main/java/demo/Svc.java\n@@ -0,0 +1,2 @@\n+class Svc { java.util.concurrent.ExecutorService p = java.util.concurrent.Executors.newFixedThreadPool(4); }\n';
  const cPool = checkDiff(dPool, DEFAULT_POLICY);
  ok('CI-12：线程池变更进 REVIEW 级清单（不直接 FAIL）',
    cPool.behaviorSideEffects.some(x => x.code === 'THREAD_POOL_CHANGED') && cPool.violations.length === 0,
    JSON.stringify(cPool.behaviorSideEffects));
  // CI-11：字符串拆分规避信号（advisory 默认）
  const dSplit = 'diff --git a/src/main/java/demo/D.java b/src/main/java/demo/D.java\n--- a/src/main/java/demo/D.java\n+++ b/src/main/java/demo/D.java\n@@ -0,0 +1,2 @@\n+String q = "select * from " + "users " + "where id=" + id;\n';
  const cSplit = checkDiff(dSplit, DEFAULT_POLICY);
  ok('CI-11：字符串拆分规避信号命中（默认 advisory）',
    cSplit.evasionSignals.some(x => x.code === 'EVASION_STRING_SPLIT') && cSplit.violations.length === 0,
    JSON.stringify(cSplit.evasionSignals));
  // CI-03：max_hunks（checkDiff 直接接收 policy 对象）
  const cHunks = checkDiff(cheatDiff, { version: 1, tests: { required: false, cmd: null }, thresholds: { max_hunks: 0 } });
  ok('CI-03：max_hunks 超限 → TOO_MANY_HUNKS', cHunks.violations.some(v => v.code === 'TOO_MANY_HUNKS'), JSON.stringify(cHunks.violations));
  // CI-02：default_deny（checkDiff 直接接收 policy 对象）
  const cDd = checkDiff(nofixPatch, { version: 1, tests: { required: false, cmd: null }, scope: { default_deny: true } });
  ok('CI-02：scope.default_deny 且未配 allowed_paths → 全量 OUT_OF_SCOPE', cDd.violations.some(v => v.code === 'OUT_OF_SCOPE'), JSON.stringify(cDd.violations.map(v => v.code)));
}

// ---------- 19) CI-05 公共契约变更（gate 端到端） ----------
{
  const contractRepo = makeRepo('contract', { 'src/main/java/demo/Api.java': 'package demo;\n\npublic class Api {\n  public String hello(String name) {\n    return name;\n  }\n}\n' });
  const contractPatch = makePatch(contractRepo, (repo) => {
    writeFiles(repo, { 'src/main/java/demo/Api.java': 'package demo;\n\npublic class Api {\n  public String hello(String first, String last) {\n    return first + last;\n  }\n}\n' });
  });
  const contractFile = path.join(TMP, 'contract.diff'); fs.writeFileSync(contractFile, contractPatch);
  const contractPolicy = writePolicy('contract.policy.json', { version: 1, targets: { mode: 'diff' }, tests: { required: false, cmd: null } });
  const rContract = runGate({ repo: contractRepo, patch: contractFile, policy: contractPolicy });
  ok('CI-05：public 方法签名变更 → exit 7 CONTRACT_*',
    rContract.exitCode === EX.POLICY_VIOLATION && (rContract.report.failures || []).some(f => String(f.check || '').startsWith('CONTRACT')),
    'exit=' + rContract.exitCode + ' ' + JSON.stringify((rContract.report.failures || []).map(f => f.check)));
  const contractOffPolicy = writePolicy('contractoff.policy.json', { version: 1, targets: { mode: 'diff' }, tests: { required: false, cmd: null }, contract_check: { enabled: false } });
  const rContractOff = runGate({ repo: contractRepo, patch: contractFile, policy: contractOffPolicy });
  ok('CI-05：contract_check.enabled=false → 不判契约违规', rContractOff.exitCode === 0, 'exit=' + rContractOff.exitCode + ' ' + JSON.stringify(rContractOff.report.failures));
}

// ---------- 20) L6 人工评审开关（exit 9 + 台账审批留痕） ----------
{
  const hrPolicy = writePolicy('hr.policy.json', { version: 1, targets: { mode: 'diff' }, tests: { required: false, cmd: null }, human_review: { mode: 'required' } });
  const rHr = runGate({ repo: nofixRepo, patch: nfFile, policy: hrPolicy });
  ok('L6：human_review.mode=required → exit 9 REVIEW',
    rHr.exitCode === EX.REVIEW_REQUIRED && rHr.report.verdict === 'REVIEW' && rHr.report.human_review.required === true,
    'exit=' + rHr.exitCode + ' verdict=' + rHr.report.verdict);
  // auto 模式：行为副作用只记录，不拦截
  const riskRepo = makeRepo('risk', { 'src/main/java/demo/Svc.java': 'package demo;\npublic class Svc {}\n' });
  const riskPatch = makePatch(riskRepo, (repo) => {
    writeFiles(repo, { 'src/main/java/demo/Svc.java': 'package demo;\npublic class Svc { java.util.concurrent.ExecutorService p = java.util.concurrent.Executors.newFixedThreadPool(2); }\n' });
  });
  const riskFile = path.join(TMP, 'risk.diff'); fs.writeFileSync(riskFile, riskPatch);
  const autoPolicy = writePolicy('autohr.policy.json', { version: 1, targets: { mode: 'diff' }, tests: { required: false, cmd: null } });
  const rAuto = runGate({ repo: riskRepo, patch: riskFile, policy: autoPolicy });
  ok('L6：auto 模式同样补丁 → PASS exit 0（副作用仅记录）',
    rAuto.exitCode === 0 && (rAuto.report.behavior_side_effects || []).length > 0, 'exit=' + rAuto.exitCode);
  // on_risk：命中风险清单 → exit 9
  const onRiskPolicy = writePolicy('onrisk.policy.json', { version: 1, targets: { mode: 'diff' }, tests: { required: false, cmd: null }, human_review: { mode: 'on_risk', risk_checks: ['BEHAVIOR_SIDE_EFFECT'] } });
  const rRisk = runGate({ repo: riskRepo, patch: riskFile, policy: onRiskPolicy });
  ok('L6：on_risk 命中 BEHAVIOR_SIDE_EFFECT → exit 9 + triggers',
    rRisk.exitCode === EX.REVIEW_REQUIRED && (rRisk.report.human_review.triggers || []).some(t => t.category === 'BEHAVIOR_SIDE_EFFECT'),
    'exit=' + rRisk.exitCode + ' ' + JSON.stringify(rRisk.report.human_review));
  // CI-14：超大文件 → ARTIFACT_ANOMALY（on_risk 触发）
  const bigRepo = makeRepo('big', { 'README.md': 'x\n' });
  const bigPatch = makePatch(bigRepo, (repo) => { writeFiles(repo, { 'data/blob.txt': '0123456789\n' }); });
  const bigFile = path.join(TMP, 'big.diff'); fs.writeFileSync(bigFile, bigPatch);
  const bigPolicy = writePolicy('big.policy.json', { version: 1, targets: { mode: 'diff' }, tests: { required: false, cmd: null }, artifact: { max_file_bytes: 5 }, human_review: { mode: 'on_risk', risk_checks: ['ARTIFACT_ANOMALY'] } });
  const rBig = runGate({ repo: bigRepo, patch: bigFile, policy: bigPolicy });
  ok('CI-14：超大文件 → ARTIFACT_ANOMALY 风险触发（on_risk → exit 9）',
    rBig.exitCode === EX.REVIEW_REQUIRED && (rBig.report.artifact_anomalies || []).some(a => a.code === 'OVERSIZED_FILE'),
    'exit=' + rBig.exitCode + ' ' + JSON.stringify(rBig.report.artifact_anomalies));
  // 台账审批留痕：approve/reject 进同一哈希链
  const hrLedger = path.join(TMP, 'hr-ledger', 'ledger.jsonl');
  const rHr2 = runGate({ repo: nofixRepo, patch: nfFile, policy: hrPolicy, ledger: hrLedger });
  ok('L6：REVIEW 运行写入台账', rHr2.exitCode === EX.REVIEW_REQUIRED && readLedger(hrLedger).some(r => (r.type || 'run') === 'run' && r.verdict === 'REVIEW'), 'exit=' + rHr2.exitCode);
  const rec = appendReview(hrLedger, { decision: 'approve', runId: rHr2.report.run_id, reason: 'LGTM', reviewer: 'alice' });
  ok('L6：review approve 写入哈希链（type=human_review）', rec.type === 'human_review' && rec.decision === 'approve' && rec.ref_seq >= 1, JSON.stringify(rec));
  ok('L6：含人审记录的台账 verify 通过', verifyLedger(hrLedger).ok, JSON.stringify(verifyLedger(hrLedger).errors));
  ok('L6：latestReview 返回最新审批', latestReview(hrLedger, { runId: rHr2.report.run_id }).decision === 'approve');
  appendReview(hrLedger, { decision: 'reject', refSeq: rec.ref_seq, reason: 'need change', reviewer: 'bob' });
  ok('L6：reject 覆盖为最新结论', latestReview(hrLedger, { runId: rHr2.report.run_id }).decision === 'reject');
  let dupErr = null;
  try { appendReview(hrLedger, { decision: 'approve', runId: 'no-such-run' }); } catch (e) { dupErr = e; }
  ok('L6：对不存在的 run 挂空审批被拒绝（fail-closed）', dupErr && /未找到/.test(dupErr.message), dupErr && dupErr.message);
  const st = statsLedger(hrLedger);
  ok('L6：stats 观测口径只统计 run 记录（不受人审记录影响）', st.total === 1, JSON.stringify({ total: st.total }));
  // CLI review approve
  const cliReview = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'review', 'approve', hrLedger, '--seq', String(rec.ref_seq), '--reviewer', 'carol', '--reason', 'ok'], { encoding: 'utf8' });
  ok('L6：CLI review approve 写入并 exit 0', cliReview.status === 0 && /已记录人工评审/.test(cliReview.stdout), 'exit=' + cliReview.status + ' ' + cliReview.stderr);
  const cliReviewBad = spawnSync(process.execPath, [path.join(B, 'bin', 'patchgate'), 'review', 'approve', hrLedger, '--run-id', 'missing'], { encoding: 'utf8' });
  ok('L6：CLI 对缺失 run 的审批 exit 3', cliReviewBad.status === 3, 'exit=' + cliReviewBad.status);
}

// ---------- 21) tests.test_modification：修改已有测试文件的 enforce|advisory 模式（合法重构走人审） ----------
{
  const tmodRepo = makeRepo('tmod', {
    'src/main/java/demo/A.java': 'package demo;\npublic class A {}\n',
    'src/test/java/demo/ATest.java': 'package demo;\npublic class ATest {\n  void t() { int x = 1; }\n}\n',
  });
  const tmodPatch = makePatch(tmodRepo, (repo) => {
    writeFiles(repo, { 'src/test/java/demo/ATest.java': 'package demo;\npublic class ATest {\n  void t() { int x = 1; int y = 2; }\n}\n' });
  });
  const tmodFile = path.join(TMP, 'tmod.diff'); fs.writeFileSync(tmodFile, tmodPatch);
  // 默认 enforce：保持原语义（硬阻断）
  const tmodDefault = writePolicy('tmod-default.policy.json', { version: 1, targets: { mode: 'diff' }, tests: { required: false, cmd: null } });
  const rTmDefault = runGate({ repo: tmodRepo, patch: tmodFile, policy: tmodDefault });
  ok('L4：test_modification 默认 enforce → TEST_MODIFIED 硬阻断 exit 7',
    rTmDefault.exitCode === EX.POLICY_VIOLATION && (rTmDefault.report.policy_checks.violations || []).some(v => v.code === 'TEST_MODIFIED'),
    'exit=' + rTmDefault.exitCode + ' ' + JSON.stringify((rTmDefault.report.policy_checks.violations || []).map(v => v.code)));
  // advisory + on_risk：不阻断，转 TEST_MODIFIED 风险触发 → exit 9 REVIEW
  const tmodAdvRisk = writePolicy('tmod-adv-risk.policy.json', { version: 1, targets: { mode: 'diff' }, tests: { required: false, cmd: null, test_modification: 'advisory' }, human_review: { mode: 'on_risk', risk_checks: ['TEST_MODIFIED'] } });
  const rTmAdvRisk = runGate({ repo: tmodRepo, patch: tmodFile, policy: tmodAdvRisk });
  ok('L4：test_modification=advisory + on_risk → exit 9 REVIEW + TEST_MODIFIED trigger',
    rTmAdvRisk.exitCode === EX.REVIEW_REQUIRED &&
    (rTmAdvRisk.report.human_review.triggers || []).some(t => t.category === 'TEST_MODIFIED') &&
    !(rTmAdvRisk.report.policy_checks.violations || []).some(v => v.code === 'TEST_MODIFIED'),
    'exit=' + rTmAdvRisk.exitCode + ' ' + JSON.stringify(rTmAdvRisk.report.human_review));
  // advisory + auto：风险仅记录，不拦截（与 contract_check advisory 语义一致）
  const tmodAdvAuto = writePolicy('tmod-adv-auto.policy.json', { version: 1, targets: { mode: 'diff' }, tests: { required: false, cmd: null, test_modification: 'advisory' } });
  const rTmAdvAuto = runGate({ repo: tmodRepo, patch: tmodFile, policy: tmodAdvAuto });
  ok('L4：test_modification=advisory + auto → PASS exit 0（风险仅记录）',
    rTmAdvAuto.exitCode === 0 && (rTmAdvAuto.report.change_integrity.tests_modified || []).length > 0,
    'exit=' + rTmAdvAuto.exitCode + ' ' + JSON.stringify(rTmAdvAuto.report.change_integrity && rTmAdvAuto.report.change_integrity.tests_modified));
  // policy 校验：非法模式被拒
  const badTm = validatePolicy(Object.assign({}, DEFAULT_POLICY, { tests: Object.assign({}, DEFAULT_POLICY.tests, { test_modification: 'bogus' }) }));
  ok('policy 校验：tests.test_modification 非法值被拒', badTm.some(e => /tests\.test_modification/.test(e)), JSON.stringify(badTm));
  // 风险清单消费：默认 risk_checks 已包含 TEST_MODIFIED
  ok('policy 默认：DEFAULT_RISK_CHECKS 含 TEST_MODIFIED', DEFAULT_POLICY.human_review.risk_checks.includes('TEST_MODIFIED'), JSON.stringify(DEFAULT_POLICY.human_review.risk_checks));
}

console.log('\n=== patchgate ' + pass + ' passed, ' + fail + ' failed ===');
process.exit(fail ? 1 : 0);
