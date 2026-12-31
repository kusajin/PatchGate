'use strict';
// dispose 扩展回归：G0 拦截 + 非交互 --id 决策落盘（独立运行，不重复加载 run.js）
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'galamoth');
const ENV = { ...process.env, GALAMOTH_RULES_DIR: path.join(ROOT, 'rules') };
const call = (args, cwd) => spawnSync(process.execPath, [BIN, ...args], { cwd, env: ENV, encoding: 'utf8' });
let P = 0, F = 0;
const ok = (n, c, info) => { c ? P++ : F++; console.log((c ? '✔ ' : '✘ ') + n + (c ? '' : '   ← ' + info)); };
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'galamoth-dispose-ext-'));
try {
  const g = a => spawnSync('git', a, { cwd: d, encoding: 'utf8', stdio: 'ignore' });
  g(['init', '-q']); g(['config', 'user.email', 't@t']); g(['config', 'user.name', 't']);
  fs.mkdirSync(path.join(d, 'src'), { recursive: true });
  fs.writeFileSync(path.join(d, 'src', 'A.java'), 'public class A { void f(String n){ st.execute("select * from u where id=" + n); } }\n');
  g(['add', '-A']); g(['commit', '-qm', 'init']);
  // 1) G0 脏树拦截（exit 26）
  fs.writeFileSync(path.join(d, 'dirty.txt'), 'dirty');
  const rDirty = call(['dispose', '--list', d, '--accept-terms'], d);
  ok('T-DISPOSE-EXT-1 脏树 G0 拦截 exit26', rDirty.status === 26, 'exit=' + rDirty.status);
  fs.unlinkSync(path.join(d, 'dirty.txt'));
  // 2) --list 输出 key 且 --id 决策落盘
  const rList = call(['dispose', '--list', d, '--accept-terms'], d);
  const key = (rList.stdout.match(/(sqli-concat@\S+?)(?::\d+)?\s/) || [])[1];
  ok('T-DISPOSE-EXT-2 --list 给出 key', !!key, rList.stdout.slice(0, 160));
  if (key) {
    const rDec = call(['dispose', '--id', key, '--decision', 'manual_fix', '--reason', '人工处理', '--accept-terms'], d);
    let dec = { entries: [] };
    try { dec = JSON.parse(fs.readFileSync(path.join(d, '.galamoth', 'decisions.json'), 'utf8')); } catch (e) {}
    ok('T-DISPOSE-EXT-3 --id 决策落盘', rDec.status === 0 && dec.entries.some(e => e.key === key && e.decision === 'manual_fix'), 'exit=' + rDec.status);
  }
} finally {
  try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {}
}
console.log('=== dispose-ext ' + P + ' passed, ' + F + ' failed ===');
process.exitCode = F ? 1 : 0;
