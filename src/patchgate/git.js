'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

function git(args, cwd, opts = {}) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    input: opts.input,
    env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }),
  });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim(), error: r.error };
}

function isGitRepo(repo) {
  const r = git(['rev-parse', '--is-inside-work-tree'], repo);
  return r.status === 0 && r.stdout === 'true';
}

function topLevel(repo) {
  const r = git(['rev-parse', '--show-toplevel'], repo);
  return r.status === 0 ? r.stdout : null;
}

// 仓库子目录相对 git 根的路径（'' 表示 repo 就是 git 根）
function subdirOf(repo) {
  const top = topLevel(repo);
  if (!top) return '';
  const rel = path.relative(path.resolve(top), path.resolve(repo)).replace(/\\/g, '/');
  return rel === '.' ? '' : rel;
}

function resolveCommit(repo, ref) {
  const r = git(['rev-parse', '--verify', (ref || 'HEAD') + '^{commit}'], repo);
  if (r.status !== 0) throw new Error('无法解析 base commit: ' + (ref || 'HEAD') + ' (' + r.stderr + ')');
  return r.stdout;
}

function createWorktree(repo, baseRef) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'patchgate-wt-'));
  const dir = path.join(parent, 'wt');
  const r = git(['worktree', 'add', '--detach', dir, baseRef], repo);
  if (r.status !== 0) {
    try { fs.rmSync(parent, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    throw new Error('git worktree add 失败: ' + (r.stderr || r.stdout));
  }
  return dir;
}

function removeWorktree(repo, dir) {
  if (!dir) return { ok: true };
  const r = git(['worktree', 'remove', '--force', dir], repo);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  const parent = path.dirname(dir);
  if (path.basename(dir) === 'wt' && path.basename(parent).startsWith('patchgate-wt-')) {
    try { fs.rmSync(parent, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  try { git(['worktree', 'prune'], repo); } catch (e) { /* ignore */ }
  return { ok: r.status === 0 || !fs.existsSync(dir), detail: r.stderr };
}

function applyPatch(worktree, patchText) {
  return git(['apply', '--whitespace=nowarn', '-'], worktree, { input: patchText });
}

function commitAll(worktree, msg) {
  git(['-c', 'user.name=patchgate', '-c', 'user.email=patchgate@local', 'add', '-A'], worktree);
  return git(['-c', 'user.name=patchgate', '-c', 'user.email=patchgate@local', 'commit', '-q', '--no-verify', '--allow-empty', '-m', msg], worktree);
}

function isClean(worktree) {
  const r = git(['status', '--porcelain'], worktree);
  return r.status === 0 && r.stdout === '';
}

module.exports = { git, isGitRepo, topLevel, subdirOf, resolveCommit, createWorktree, removeWorktree, applyPatch, commitAll, isClean };
