'use strict';
/**
 * G0 前置体检：在扫任何文件前判定仓库是否"可信可读"。
 * 退出码语义（v0.1-r2 全序，唯一权威）：
 *   3  NOT_IMPLEMENTED（fix 等未实现动词）
 *   21 NOT_GIT（v0.1 唯一输入是 git ls-files，非 git 硬拒）
 *   23 UNSAFE_REPO（hooks / filter / textconv / 危险构建插件 —— "仓库是攻击者"）
 *   24 RULES_TAMPERED（rules/ 的 sha256 与 rules.lock 不符）
 *   26 DIRTY_WORKTREE（工作区脏，拒绝在脏树上出 verdict）
 *   27 NO_CONTAINER（v0.1 不用容器，仅信息；不阻断只读分诊）
 * 优先级全序：3 > 24 > 23 > 26 > 21 > 27 > 0
 *   即：仓库既脏(26)又有hooks(23) → 报 23（先喊仓库是攻击者，不让人去 commit）
 */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sh(cmd, cwd) {
  try { return execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
  catch (e) { return null; }
}

// 递归算 rules/ 目录的聚合 sha256（确定性：按相对路径排序）
function hashRulesDir(rulesDir) {
  const files = [];
  (function walk(d) {
    for (const f of fs.readdirSync(d).sort()) {
      const p = path.join(d, f);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (f.endsWith('.json')) files.push(p);
    }
  })(rulesDir);
  const h = crypto.createHash('sha256');
  for (const f of files) {
    const rel = path.relative(rulesDir, f).split(path.sep).join('/'); // 跨平台归一化：Windows \ → /
    // 换行归一化：Windows(CRLF) 与 Linux(LF) 必须得到同一摘要，否则跨平台 RULES_TAMPERED
    h.update(rel + '\0' + fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n') + '\n');
  }
  return { digest: 'sha256:' + h.digest('hex').slice(0, 16), files };
}

/**
 * @returns {{code:number, failureClass:string, detail:object}}  code=0 表示可进入只读分诊
 */
function g0Probe(repoRoot, opts = {}) {
  const rulesDir = opts.rulesDir || (process.env.GALAMOTH_RULES_DIR ? path.resolve(__dirname, '..', process.env.GALAMOTH_RULES_DIR) : path.join(__dirname, '..', 'rules'));
  const trustRepo = !!opts.trustRepo;
  const detail = { repo: repoRoot, checks: [] };

  // 24 RULES_TAMPERED —— 最高优先（规则被改则一切判定不可信）
  const lockPath = path.join(rulesDir, '_meta', 'rules.lock');
  const { digest } = hashRulesDir(rulesDir);
  detail.rulesDigest = digest;
  if (fs.existsSync(lockPath)) {
    const locked = fs.readFileSync(lockPath, 'utf8').trim();
    if (locked !== digest) {
      detail.checks.push('rulesDigest mismatch: locked=' + locked + ' now=' + digest);
      return { code: 24, failureClass: 'RULES_TAMPERED', detail };
    }
  }
  detail.checks.push('G0-a rules digest OK ' + digest);

  // 21 NOT_GIT
  const isGit = sh('git rev-parse --is-inside-work-tree', repoRoot) === 'true';
  if (!isGit) {
    detail.checks.push('G0 not-a-git-repo');
    return { code: 21, failureClass: 'NOT_GIT', detail };
  }
  const top = sh('git rev-parse --show-toplevel', repoRoot);
  detail.gitRoot = top;

  // 23 UNSAFE_REPO（先于 26：仓库是攻击者 > 工作区脏）
  // 23a 非 sample 的 git hook
  const hooksDir = path.join(top, '.git', 'hooks');
  if (fs.existsSync(hooksDir)) {
    const bad = fs.readdirSync(hooksDir).filter(f => !f.endsWith('.sample') && !f.startsWith('.'));
    if (bad.length) { detail.checks.push('hooks:' + bad.join(','));
      if (!trustRepo) return { code: 23, failureClass: 'UNSAFE_REPO', reason: 'git-hooks', detail }; }
  }
  // 23b core.hooksPath 指向自定义目录
  const hp = sh('git config --get core.hooksPath', top);
  if (hp && !trustRepo) { detail.checks.push('core.hooksPath=' + hp); return { code: 23, failureClass: 'UNSAFE_REPO', reason: 'core.hooksPath', detail }; }
  // 23c .gitattributes filter/textconv
  const gaPath = path.join(top, '.gitattributes');
  if (fs.existsSync(gaPath)) {
    const ga = fs.readFileSync(gaPath, 'utf8');
    if (/filter\s*=/.test(ga) || /textconv\s*=/.test(ga)) {
      detail.checks.push('.gitattributes filter/textconv');
      if (!trustRepo) return { code: 23, failureClass: 'UNSAFE_REPO', reason: 'gitattributes-filter', detail };
    }
  }
  // 23d 危险构建插件（pom 里 antrun/exec）
  const pomCandidates = sh('git ls-files "*pom.xml" "*build.gradle"', top);
  if (pomCandidates) {
    for (const rel of pomCandidates.split('\n').filter(Boolean)) {
      const abs = path.join(top, rel);
      if (!fs.existsSync(abs)) continue;
      const txt = fs.readFileSync(abs, 'utf8');
      if (/maven-antrun-plugin|exec-maven-plugin|<exec\.maven\.plugin/.test(txt) || /\$\{env\.[A-Z_]+\}/.test(txt)) {
        detail.checks.push('dangerous-build-plugin in ' + rel);
        if (!trustRepo) return { code: 23, failureClass: 'UNSAFE_REPO', reason: 'build-plugin:' + rel, detail };
      }
    }
  }

  // 26 DIRTY_WORKTREE（在 23 之后）
  // 不能用 sh()：它 trim() 会吃掉状态位前的空格（" M path" → "M path"），导致路径切片错位
  let porcelainRaw;
  try { porcelainRaw = execSync('git status --porcelain', { cwd: top, stdio: ['ignore', 'pipe', 'ignore'] }).toString(); }
  catch (e) { porcelainRaw = null; }
  if (porcelainRaw === null) {
    // git status 失败（仓库锁/损坏/权限）不能当成"干净"放行，保守阻断
    detail.checks.push('git status --porcelain failed');
    return { code: 26, failureClass: 'DIRTY_WORKTREE', detail };
  }
  const isToolPath = p => /^\.galamoth(\/|$)/.test(p) || /^reports(\/|$)/.test(p);
  const unquote = p => p.replace(/^"|"$/g, '');
  const porcelain = porcelainRaw.split(/\r?\n/).filter(l => {
    if (!l || /^## /.test(l)) return false; // 分支行不算脏
    // BUG-FIX: galamoth 自己产生的台账/报告不算脏（否则 dispose 写完就永远 scan/apply 不了）
    // rename/copy 输出形如 "R  old.java -> new.java"：按箭头右侧的新路径过滤，
    // 若旧路径是真实代码而新路径落在工具目录（把源码移走），仍算脏。
    const raw = l.slice(3);
    const arrow = raw.indexOf(' -> ');
    const oldPath = arrow >= 0 ? unquote(raw.slice(0, arrow)) : null;
    const newPath = arrow >= 0 ? unquote(raw.slice(arrow + 4)) : unquote(raw);
    if (!newPath) return false;
    if (isToolPath(newPath)) return !!(oldPath && !isToolPath(oldPath));
    return true;
  });
  if (porcelain && porcelain.length) {
    detail.checks.push('dirty worktree');
    return { code: 26, failureClass: 'DIRTY_WORKTREE', detail };
  }

  // 27 NO_CONTAINER（信息，不阻断 v0.1 只读）
  let container = false;
  try { execSync('docker info', { stdio: 'ignore' }); container = true; } catch (e) {}
  detail.containerAvailable = container;
  if (!container) detail.checks.push('containerAvailable:false → v0.2 autofix 顺延，v0.1 只读继续');

  return { code: 0, failureClass: 'OK', detail };
}

module.exports = { g0Probe, hashRulesDir };
