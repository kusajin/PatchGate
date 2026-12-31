#!/usr/bin/env node
'use strict';
// 一键运行多模型交叉验证（patchgate cross 的薄封装）
// 直接跑：node scripts/cross.js [选项]
// 默认 spec = examples/cross-spec.yml，输出 = out/cross，台账 = out/ledger.jsonl
// 支持环境变量：PATCHGATE_CROSS_SPEC / PATCHGATE_CROSS_OUT / PATCHGATE_LEDGER /
//               PATCHGATE_MR_ID / PATCHGATE_CROSS_STRICT=1
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'patchgate');
const DEFAULT_SPEC = path.join(ROOT, 'examples', 'cross-spec.yml');
const DEFAULT_OUT = path.join(ROOT, 'out', 'cross');
const DEFAULT_LEDGER = path.join(ROOT, 'out', 'ledger.jsonl');

function usage() {
  return [
    '用法: node scripts/cross.js [选项]',
    '  --spec <file>         交叉验证 spec（默认 PATCHGATE_CROSS_SPEC 或 examples/cross-spec.yml）',
    '  --out-dir <dir>       产物目录（默认 PATCHGATE_CROSS_OUT 或 out/cross）',
    '  --ledger <file>       台账路径（默认 PATCHGATE_LEDGER 或 out/ledger.jsonl）',
    '  --no-ledger           不写台账',
    '  --mr <id>             MR/PR 标识（默认 PATCHGATE_MR_ID）',
    '  --repo <dir>          覆盖 spec 中用例的 repo',
    '  --timeout-min <n>     单个 fixer/verifier 超时分钟数',
    '  --strict              有用例未通过时返回 exit 7（亦可用 PATCHGATE_CROSS_STRICT=1）',
    '  --no-enhance          关闭内置增强扫描',
    '  --json                stdout 输出完整 JSON 结果',
    '  --events              stderr 输出 NDJSON 阶段事件',
    '  --init [file]         从示例模板复制一份 spec 后退出（默认 ./cross-spec.yml）',
    '  --help                显示帮助',
    '',
    '退出码: 0 通过/未启用 --strict | 3 用法/配置错误 | 7 --strict 下用例未通过',
  ].join('\n');
}

function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const x = argv[i];
    const next = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        process.stderr.write('选项缺少参数: ' + x + '\n');
        process.exit(3);
      }
      return argv[++i];
    };
    if (x === '--help' || x === '-h') a.help = true;
    else if (x === '--spec') a.spec = next();
    else if (x.startsWith('--spec=')) a.spec = x.slice(7);
    else if (x === '--out-dir') a.outDir = next();
    else if (x.startsWith('--out-dir=')) a.outDir = x.slice(10);
    else if (x === '--ledger') a.ledger = next();
    else if (x.startsWith('--ledger=')) a.ledger = x.slice(9);
    else if (x === '--no-ledger') a.noLedger = true;
    else if (x === '--mr') a.mr = next();
    else if (x.startsWith('--mr=')) a.mr = x.slice(5);
    else if (x === '--repo') a.repo = next();
    else if (x.startsWith('--repo=')) a.repo = x.slice(7);
    else if (x === '--timeout-min') a.timeoutMin = next();
    else if (x.startsWith('--timeout-min=')) a.timeoutMin = x.slice(14);
    else if (x === '--strict') a.strict = true;
    else if (x === '--no-enhance') a.noEnhance = true;
    else if (x === '--json') a.json = true;
    else if (x === '--events') a.events = true;
    else if (x === '--init') { a.init = true; a.initTarget = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'cross-spec.yml'; }
    else if (x.startsWith('--init=')) { a.init = true; a.initTarget = x.slice(7); }
    else { process.stderr.write('未知选项: ' + x + '\n\n' + usage() + '\n'); process.exit(3); }
  }
  return a;
}

function main() {
  const a = parseArgs(process.argv);
  if (a.help) { process.stdout.write(usage() + '\n'); return; }

  if (a.init) {
    const dst = path.resolve(a.initTarget);
    if (fs.existsSync(dst)) { process.stderr.write('目标已存在，未覆盖: ' + dst + '\n'); process.exit(3); }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(DEFAULT_SPEC, dst);
    process.stdout.write('已复制 cross spec 模板: ' + dst + '\n');
    return;
  }

  const spec = path.resolve(a.spec || process.env.PATCHGATE_CROSS_SPEC || DEFAULT_SPEC);
  if (!fs.existsSync(spec)) {
    process.stderr.write('spec 不存在: ' + spec + '\n可先运行 node scripts/cross.js --init my-cross.yml 生成模板\n');
    process.exit(3);
  }
  const outDir = path.resolve(a.outDir || process.env.PATCHGATE_CROSS_OUT || DEFAULT_OUT);
  const ledger = a.noLedger ? null : path.resolve(a.ledger || process.env.PATCHGATE_LEDGER || DEFAULT_LEDGER);
  const mr = a.mr || process.env.PATCHGATE_MR_ID || null;
  const strict = a.strict || process.env.PATCHGATE_CROSS_STRICT === '1';

  fs.mkdirSync(outDir, { recursive: true });
  if (ledger) fs.mkdirSync(path.dirname(ledger), { recursive: true });

  const args = [CLI, 'cross', '--spec', spec, '--out-dir', outDir];
  if (ledger) args.push('--ledger', ledger);
  if (mr) args.push('--mr', mr);
  if (a.repo) args.push('--repo', a.repo);
  if (a.timeoutMin) args.push('--timeout-min', a.timeoutMin);
  if (strict) args.push('--strict');
  if (a.noEnhance) args.push('--no-enhance');
  if (a.json) args.push('--json');
  if (a.events) args.push('--events');

  const log = (msg) => process.stderr.write('[cross] ' + msg + '\n');
  log('spec=' + spec + ' out=' + outDir + (ledger ? ' ledger=' + ledger : '') + (mr ? ' mr=' + mr : '') + (strict ? ' strict=1' : ''));

  const r = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
  if (r.error) { log('启动失败: ' + r.error.message); process.exit(3); }
  const code = r.status == null ? 3 : r.status;

  const resultFile = path.join(outDir, 'cross-result.json');
  if (fs.existsSync(resultFile)) {
    try {
      const j = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
      const s = j.summary || {};
      log('结果: cases=' + s.cases + ' variants=' + s.variants + ' gate_pass=' + s.gate_pass +
        ' verifier_reject=' + s.verifier_reject + ' cases_pass=' + s.cases_pass +
        ' errors=' + (j.errors || []).length);
      for (const c of (j.cases || [])) {
        if (c.confidence) log('  · ' + c.id + ': ' + c.verdict + ' / ' + c.confidence);
      }
    } catch (e) { log('结果解析失败: ' + e.message); }
    log('产物: ' + path.join(outDir, 'cross-result.md') + ' , ' + resultFile);
  }
  process.exit(code);
}

main();
