/* 跨平台定位 POSIX shell：Windows 上 sh 常不在 PATH，但 Git for Windows 自带 bin/sh.exe */
'use strict';
const cp = require('child_process'), fs = require('fs'), path = require('path');

function candidates() {
  const out = [];
  if (process.platform === 'win32') {
    const gitRoots = [];
    try { gitRoots.push(path.resolve(path.dirname(cp.execSync('git --exec-path', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()), '..', '..')); } catch (e) {}
    for (const k of ['ProgramFiles', 'ProgramFiles(x86)']) if (process.env[k]) gitRoots.push(path.join(process.env[k], 'Git'));
    if (process.env.LOCALAPPDATA) gitRoots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Git'));
    for (const g of gitRoots) out.push(path.join(g, 'bin', 'sh.exe'), path.join(g, 'usr', 'bin', 'sh.exe'));
  }
  if (process.env.SHELL) out.push(process.env.SHELL);
  out.push('sh');
  return out;
}

let resolved;
function resolveSh() {
  if (resolved !== undefined) return resolved;
  for (const c of candidates()) {
    if (c !== 'sh' && !fs.existsSync(c)) continue;
    const r = cp.spawnSync(c, ['-c', 'exit 0'], { stdio: 'ignore' });
    if (!r.error && r.status === 0) return (resolved = c);
  }
  throw new Error('未找到 POSIX sh（Windows 需安装 Git for Windows 或把 sh 加入 PATH）');
}

const sh = (c, d) => {
  const r = cp.spawnSync(resolveSh(), ['-c', c], { cwd: d, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) throw r.error;
  return r;
};

module.exports = { sh, resolveSh };
