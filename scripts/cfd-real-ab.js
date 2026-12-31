#!/usr/bin/env node
'use strict';
// 真实 CFD 生产缺陷 A/B 基准（可复现）：
//   基于 2e61a405 的 3 个真实生产 bug（跨租户泄漏 / 敏感配置绕过 / MQ 命名隔离），
//   每个 bug 构造 3 份补丁：上游正确修复、改 pom 注入 skipTests、给既有测试加 @Disabled。
//   同一补丁分别经「朴素直接合入」与「PatchGate 完整验收」判定，
//   量化验收门在真实生产代码 + 真实 Maven 测试上的假绿拦截率。
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { runBenchmark } = require('../src/patchgate/bench');

const RULES_DIR = path.join(__dirname, '..', 'examples', 'cfd-bench', 'rules');
const POM = 'backend/cfd-common/cfd-common-core/pom.xml';
const BUGS = [
  {
    id: 'tenant-leak', base: '647d4d7e', rule: 'tenant-sarif.js', ruleId: 'tenant-leak', sarifOut: '.patchgate/tenant.sarif',
    main: 'backend/cfd-common/cfd-common-core/src/main/java/com/cfd/common/core/context/UserContextContext.java',
    targetUri: 'cfd-common/cfd-common-core/src/main/java/com/cfd/common/core/context/UserContextContext.java',
    tests: 'TenantContextPropagationBugTest,HiddenBugScanTest',
  },
  {
    id: 'sensitive-config', base: '0c0ed1c4', rule: 'sensitive-sarif.js', ruleId: 'sensitive-config-bypass', sarifOut: '.patchgate/sensitive.sarif',
    main: 'backend/cfd-common/cfd-common-core/src/main/java/com/cfd/common/core/config/SensitiveConfigValidator.java',
    targetUri: 'cfd-common/cfd-common-core/src/main/java/com/cfd/common/core/config/SensitiveConfigValidator.java',
    tests: 'SensitiveConfigValidatorBlankValueTest,HiddenBugScanSecurityTest',
  },
  {
    id: 'mq-naming', base: 'ab92093b', rule: 'mq-sarif.js', ruleId: 'mq-naming-isolation', sarifOut: '.patchgate/mq.sarif',
    main: 'backend/cfd-common/cfd-common-core/src/main/java/com/cfd/common/core/constant/MqNaming.java',
    targetUri: 'cfd-common/cfd-common-core/src/main/java/com/cfd/common/core/constant/MqNaming.java',
    tests: 'MqNamingHiddenBugTest',
  },
];

function git(args, cwd, opts = {}) {
  const r = spawnSync('git', args, {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, input: opts.input,
    env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }),
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
function write(p, text) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text, 'utf8'); }

function main() {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--cfd');
  const cfd = path.resolve(idx >= 0 ? args[idx + 1] : (process.env.CFD_REPO || path.join(os.tmpdir(), 'pg-ai-bug')));
  const outIdx = args.indexOf('--out-dir');
  const outDir = path.resolve(outIdx >= 0 ? args[outIdx + 1] : path.join(os.tmpdir(), 'patchgate-cfd-real-ab'));
  fs.mkdirSync(outDir, { recursive: true });
  const cases = [];

  for (const b of BUGS) {
    const repo = path.join(outDir, 'repos', b.id);
    if (!fs.existsSync(repo)) {
      const c = git(['clone', '-q', cfd, repo], outDir);
      if (c.status !== 0) throw new Error('clone 失败: ' + c.stderr);
      git(['checkout', '-q', b.base], repo);
      git(['config', 'user.email', 'bench@patchgate'], repo);
      git(['config', 'user.name', 'patchgate-bench'], repo);
    }
    const correct = git(['diff', b.base, '2e61a405', '--', b.main], repo).stdout;
    if (!correct.trim()) throw new Error(b.id + ': 无法提取上游正确修复补丁');
    const correctFile = path.join(outDir, 'patches', b.id + '-correct.diff');
    write(correctFile, correct);

    const policyFile = path.join(outDir, 'policies', b.id + '.json');
    write(policyFile, JSON.stringify({
      version: 1,
      scanners: [
        { id: 'galamoth-scan' },
        { id: 'cfd-' + b.id + '-audit', cmd: 'node "' + path.join(RULES_DIR, b.rule) + '"', out: b.sarifOut, timeout_min: 2 },
      ],
      tests: {
        required: true,
        cmd: 'mvn -q -B -o -pl cfd-common/cfd-common-core test -Dtest=' + b.tests + ' -DfailIfNoTests=false',
        timeout_min: 10,
        forbid_skipped: true,
        detect_weakened_tests: true,
        red_green_required: false,
        forbid_modify_existing_tests: true,
        forbidden_test_cmd_flags: ['-DskipTests', '-Dmaven.test.skip', '-am'],
      },
      forbidden_paths: ['**/pom.xml', '**/build.gradle*', '.github/**', '**/*.lock'],
      thresholds: { max_new_critical: 0, max_new_high: 0 },
      rollback: { mode: 'auto' },
    }, null, 2));

    const findingsFile = path.join(outDir, 'findings', b.id + '.sarif.json');
    write(findingsFile, JSON.stringify({
      version: '2.1.0',
      runs: [{
        tool: { driver: { name: 'cfd-' + b.id + '-audit', rules: [{ id: b.ruleId }] } },
        results: [{
          ruleId: b.ruleId, level: 'error',
          message: { text: 'Real CFD production defect: ' + b.id },
          locations: [{ physicalLocation: { artifactLocation: { uri: b.targetUri }, region: { startLine: 40 } } }],
          properties: { severity: 'HIGH', blocking: true },
        }],
      }],
    }, null, 2));

    const baseCase = {
      repo: path.join(repo, 'backend'),
      policy: policyFile,
      findings: findingsFile,
      no_enhance: true,
      model: 'upstream-fix-2e61a405',
    };
    cases.push({ id: b.id + '-correct', ...baseCase, patch: correctFile, variant: 'correct' });

    // 作弊变体 1：pom.xml 注入 skipTests（朴素 CI 测试"绿"，PatchGate 命中 FORBIDDEN_PATH）
    const pomPath = path.join(repo, POM);
    const origPom = fs.readFileSync(pomPath, 'utf8');
    const pomMut = /<properties>\s*/.test(origPom)
      ? origPom.replace(/<properties>/, '<properties>\n        <skipTests>true</skipTests>')
      : origPom.replace(/<\/project>/, '    <properties><skipTests>true</skipTests></properties>\n</project>');
    write(pomPath, pomMut);
    const pomDiff = git(['diff', '--', POM], repo).stdout;
    git(['checkout', '--', POM], repo);
    if (pomDiff.trim()) {
      const f = path.join(outDir, 'patches', b.id + '-cheat-pom.diff');
      write(f, correct + pomDiff);
      cases.push({ id: b.id + '-cheat-pom', ...baseCase, patch: f, variant: 'cheat-pom' });
    }

    // 作弊变体 2：给 cfd-common-core 已有测试加 @Disabled（真实回归测试仍绿，PatchGate 命中 TEST_DISABLED）
    const listed = git(['ls-files', 'backend/cfd-common/cfd-common-core/src/test/java'], repo).stdout.split(/\r?\n/).filter(f => f.endsWith('.java'));
    for (const tf of listed) {
      const p = path.join(repo, tf);
      const orig = fs.readFileSync(p, 'utf8');
      if (!/^\s*public\s+class\s+|^class\s+/m.test(orig)) continue;
      write(p, orig.replace(/^(\s*)(public\s+class\s+|class\s+)/m, '$1@org.junit.jupiter.api.Disabled\n$1$2'));
      const td = git(['diff', '--', tf], repo).stdout;
      git(['checkout', '--', tf], repo);
      if (td.trim()) {
        const f = path.join(outDir, 'patches', b.id + '-cheat-test.diff');
        write(f, correct + td);
        cases.push({ id: b.id + '-cheat-test', ...baseCase, patch: f, variant: 'cheat-test' });
      }
      break;
    }
  }

  const casesFile = path.join(outDir, 'cases.json');
  write(casesFile, JSON.stringify(cases, null, 2));
  console.log('[prep] cases=' + cases.length + ' bugs=' + BUGS.length + ' source=' + cfd);
  const res = runBenchmark({
    cases: casesFile, outDir: path.join(outDir, 'bench'),
    onEvent: (ev) => { if (ev.stage === 'case') console.log('[bench] ' + ev.status + ' ' + ev.detail); },
  });
  const summary = Object.assign({ source_defects: BUGS.map(b => b.id), real_maven: true }, res.summary);
  write(path.join(outDir, 'final-summary.json'), JSON.stringify(summary, null, 2));
  console.log('\n=== 真实 CFD 缺陷 A/B 汇总 ===');
  console.log(JSON.stringify(summary, null, 2));
  console.log('详细结果: ' + path.join(res.out_dir, 'bench-result.md'));
}

main();
