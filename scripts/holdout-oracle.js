#!/usr/bin/env node
'use strict';
// 基准持有回归测试 oracle：仅在 PatchGate 验收阶段运行（AI 不可见）。
// 把隐藏测试注入隔离 worktree，执行真实 Maven 单测；若失败则输出 SARIF blocking finding，
// 成功则输出空 SARIF。命令自身始终 exit 0，由 SARIF 表达"缺陷仍存在"。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function argVal(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
}

function findGitRoot(from) {
  let root = path.resolve(from);
  for (let i = 0; i < 10; i++) {
    if (fs.existsSync(path.join(root, '.git'))) return root;
    const p = path.dirname(root);
    if (p === root) break;
    root = p;
  }
  return null;
}

function copyTree(src, dst) {
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (fs.statSync(s).isDirectory()) { fs.mkdirSync(d, { recursive: true }); copyTree(s, d); }
    else { fs.mkdirSync(path.dirname(d), { recursive: true }); fs.copyFileSync(s, d); }
  }
}

function main() {
  const cfgPath = path.resolve(argVal(process.argv.slice(2), '--config') || '');
  if (!cfgPath || !fs.existsSync(cfgPath)) { process.stderr.write('缺少 --config\n'); process.exit(2); }
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const cwd = process.cwd();
  const root = findGitRoot(cwd);
  if (!root) { process.stderr.write('未找到 git 根\n'); process.exit(2); }

  // 隐藏测试注入到 git 根下的相对路径
  copyTree(cfg.holdout_dir, root);
  const backend = path.join(root, cfg.repo_subdir || 'backend');
  const cmd = 'mvn -q -B -o -pl ' + cfg.module + ' test -Dtest=' + cfg.tests + ' -DfailIfNoTests=false';
  const r = spawnSync(cmd, {
    cwd: backend, shell: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    timeout: Math.max(60000, Number(cfg.timeout_min || 10) * 60000),
  });
  const bad = r.status !== 0 || !!r.error;
  const sarif = {
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'patchgate-holdout-oracle', rules: [{ id: cfg.rule_id || 'regression-fail' }] } },
      results: bad ? [{
        ruleId: cfg.rule_id || 'regression-fail',
        level: 'error',
        message: { text: cfg.message || 'Hidden regression test fails on candidate code' },
        locations: [{ physicalLocation: { artifactLocation: { uri: cfg.target_uri }, region: { startLine: 1 } } }],
        properties: { severity: 'HIGH', blocking: true },
      }] : [],
    }],
  };
  const out = path.resolve(cwd, '.patchgate', 'holdout.sarif');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(sarif), 'utf8');
  if (bad) {
    process.stderr.write('[holdout-oracle] REGRESSION FAIL: ' + String(r.stderr || r.stdout || r.error || '').slice(-800) + '\n');
  }
  process.exit(0);
}

main();
