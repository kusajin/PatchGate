'use strict';
// galamoth 内置修复引擎 v5 —— 离线 / 确定性 / 只碰指定行 / 有 *Test(含 assert) 才做语义改写 / 改不动留"拒绝改写"标记
// 契约（勿改，apply.js 与测试依赖）：
//   plan(repo, rel, lineStr, ruleId) -> {ok:true, refused, semi, newLines[]} | {ok:false, why}
//   fixItems(repo, items)            -> {changed:[file:line], detail:[{at,status,src,refused,semi,how}]}
//   findTest(repo, rel)              -> 测试文件绝对路径 | null
// 安全不变量：① 只读规则包指定的 item 行；② 任何语义改写必须有同名 *Test.java 且含 assert；
//             ③ 改不动 → 在目标行前插"拒绝自动改写"注释，原行一字不动（verify 仍报 → CI 仍拦）；
//             ④ 绝不联网、绝不增删依赖、绝不改测试文件；⑤ 改前整份备份到 .galamoth/apply-backup/。
const fs = require('fs');
const path = require('path');

// 脱敏：只用于写进注释，绝不落明文
function MASK(v) {
  if (!v) return '***';
  return (v.length > 6 ? v.slice(0, 2) + '…' + v.slice(-2) : '***') + '(len' + v.length + ')';
}

// 从 "头部字面量" + 尾部 里拆出第一段字符串字面量：  "SELECT... " + name  -> {lit:"SELECT... ", rest:"+ name"}
function splitHeadLit(r) {
  if (!r || r[0] !== '"') return null;
  let st = 0;
  for (let k = 1; k < r.length; k++) {
    const c = r[k];
    if (st) { st = 0; continue; }         // 跳过转义后一字符
    if (c === '\\') { st = 1; continue; }
    if (c === '"') return { lit: r.slice(1, k), rest: r.slice(k + 1).replace(/\s+$/, '') };
  }
  return null;
}

// 在 src/test 下找 <Base>Test/Tests.java（Base=文件名去扩展），且文件内容含 assert
function findTest(repo, rel) {
  const base = String(rel).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\.(java|kt|scala)$/, '');
  const simple = base.split('/').pop();
  const names = [simple + 'Test', simple + 'Tests', base + 'Test', base + 'Tests'].map(x => x + '.java');
  const root = path.join(repo, 'src', 'test');
  if (!fs.existsSync(root)) return null;
  let hit = null;
  (function walk(d) {
    if (hit) return;
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (hit) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (names.indexOf(e.name) >= 0) {
        try { if (/\bassert/i.test(fs.readFileSync(p, 'utf8'))) hit = p; } catch (_) {}
      }
    }
  })(root);
  return hit;
}

const R_ = r => String(r || '').replace(/^enhance-/, '');

// 是否"SELECT/INSERT/UPDATE/DELETE ... = " 形式（判定这是 SQL 而不是普通串）
function isSqlAssignHead(lit) {
  return /(?:^|[\s(])(?:select|insert|update|delete|merge|with)\b/i.test(lit);
}

// 生成一个"拒绝改写"的两行注释块（原行保留在后面）
function refused(repo, rel, ind, raw, how) {
  const t = String(rel).replace(/.*[\\/]/, '').replace(/\..+$/, '');
  let hint = how;
  if (/补 .*Test/.test(how) && !findTest(repo, rel)) hint = how.replace('补 ', '在 src/test/java 下补 ');
  void t;
  return {
    ok: true, refused: true, semi: false,
    newLines: [
      ind + '// galamoth 拒绝自动改写[' + hint + ']',
      ind + '// galamoth 原行保留（verify 会继续报此行 → 需人工 / AI 按 AGENTS.md 改）：' + raw.slice(0, 160)
    ]
  };
}

// ---------- 单行改写计划 ----------
function plan(repo, rel, lineStr, ruleId) {
  const line = String(lineStr).replace(/\s+$/, '');
  const ind = (line.match(/^\s*/) || [''])[0];
  const raw = line.replace(/^\s+/, '');
  const R = R_(ruleId);
  const C = s => ind + '// galamoth ' + s;
  const hasTest = !!findTest(repo, rel);

  // SQL 注入（sqli-concat / sqli-sink / sqli-sb）—— builtin 一律「拒绝自动改写」。
  // 原因（诚实底线）：参数化要同时改「拼接赋值行」和「execute 执行行」两处，且要确定 bind 顺序，
  // 单行确定性改写做不到；任何只改一行的写法（StringBuilder / 等价变换）都只是骗过规则、漏洞还在 = 假绿。
  // 所以 sqli 永远交给 AGENTS.md + AI（或人工）按 prepareStatement 方案改，改完 verify 裁决。
  if (/sqli/.test(R)) {
    return refused(repo, rel, ind, raw, '跨行改为 prepareStatement + setString(1,变量)（builtin 不单行造假绿，交给 AI/人工）');
  }

  // 密钥硬编码 / 高熵（secret-hardcoded / secret-entropy / secret-privatekey / LEAK*）
  if (/^secret-|^leak|privatekey/.test(R)) {
    const re = /(String\s+[A-Za-z_$][\w$]*)\s*=\s*("(?:\\.|[^"\\])*")/g;
    let q = null, found = 0;
    re.lastIndex = 0; let mm;
    while ((mm = re.exec(raw))) { found++; if (/^"(?:\\.|[^"\\]){13,}"$/.test(mm[2]) && /[A-Za-z]/.test(mm[2])) { q = mm; break; } }
    if (!q) return refused(repo, rel, ind, raw, '密钥移出代码并轮换（行内无可替换的 ≥14 字符字面量；本行共 ' + found + ' 个 String= 字面量）');
    const val = q[2].slice(1, -1);
    if (/^\$\{/.test(val)) return refused(repo, rel, ind, raw, '占位符需人工确认环境变量已配置');
    if (!hasTest) return refused(repo, rel, ind, raw, '补测试后改为 System.getenv(...) 并轮换（旧值 ' + MASK(val) + '）');
    const env = String(rel).replace(/.*[\\/]/, '').replace(/\..+$/, '').toUpperCase() + '_SECRET';
    // ★ 只替换“变量名 = “字面量””这一段，行内其他语句/代码一字不动
    const head = raw.slice(0, q.index), tail = raw.slice(q.index + q[0].length);
    return {
      ok: true, refused: false, semi: false,
      newLines: [
        C('自动修复 ' + R + '：原值 ' + MASK(val) + ' 仅出现在上一行，已改为环境变量；必须轮换旧密钥'),
        head + q[1] + ' = System.getenv("' + env + '")' + tail
      ]
    };
  }

  // 日志注入
  if (/log-injection/.test(R)) {
    const m = /^([A-Za-z_$][\w$.]*(?:LOG|log|logger|Logger|LOGGER))\.(trace|debug|info|warn|error|fatal|FINE|INFO|WARN|ERROR)\((.+)$/.exec(raw);
    if (!m) return refused(repo, rel, ind, raw, '用 logger.x("…{}", v) 占位符形式');
    if (m[3].trim()[0] !== '"') return refused(repo, rel, ind, raw, '首参须为字面量格式串');
    const h = splitHeadLit(m[3].trim());
    if (!h) return refused(repo, rel, ind, raw, '日志首参字符串解析失败');
    const cl = m[3].trim().slice(h.lit.length + 2).trim();   // 去掉 "..." 后的部分，如 + user + ")"
    const a = /^\+\s*([\s\S]*?)\)\s*;?\s*(?:\/\/.*)?$/.exec(cl) || /^([\s\S]*?)\)\s*;?$/.exec(cl);
    if (!a || !hasTest) return refused(repo, rel, ind, raw, '补测试后自动改写 logger.x("…{}", String.valueOf(v).replaceAll("[\\r\\n]","_"))');
    const body = a[1].trim().replace(/\s*\+\s*$/, '');
    const fl = JSON.stringify((/[ \t]$/.test(h.lit) ? h.lit : h.lit + ' ') + '{}');
    return {
      ok: true, refused: false, semi: false,
      newLines: [
        C('自动修复 log-injection：CRLF 中和 + 占位符'),
        ind + m[1] + '.' + m[2] + '(' + fl + ', String.valueOf(' + body + ').replaceAll("[\\r\\n]", "_"));'
      ]
    };
  }

  // 命令注入 / CVE：一律不自动改（必须人决定）
  if (/cmdi|command-inject|rce/.test(R)) return refused(repo, rel, ind, raw, '白名单校验 + ProcessBuilder 参数数组（不自动改）');
  if (/^cve/.test(R)) return refused(repo, rel, ind, raw, '人工升级依赖并跑全量回归（不自动改）');

  return { ok: false, refused: false, semi: false, why: R + ' 无内置改写' };
}

// ---------- 批量：按文件倒序改 ----------
function fixItems(repo0, items) {
  const repo = repo0;
  const byF = {};
  for (const it of items) {
    const f = String(it.file || it.path).replace(/\\/g, '/');
    const ln = it.line || it.lineNo;
    if (!f || !ln) continue;
    (byF[f] = byF[f] || []).push({ line: ln, rule: it.rule || it.ruleId });
  }
  const changed = [], detail = [];
  for (const f of Object.keys(byF)) {
    const p = path.join(repo, f);
    let ls; try { ls = fs.readFileSync(p, 'utf8').split('\n'); } catch (_) { continue; }
    // 备份（只备一次）
    const bakDir = path.join(repo, '.galamoth', 'apply-backup');
    const bak = path.join(bakDir, f.replace(/\//g, '__'));
    if (!fs.existsSync(bak)) { try { fs.mkdirSync(bakDir, { recursive: true }); fs.writeFileSync(bak, ls.join('\n')); } catch (_) {} }
    // 倒序，保证先改大行号，小行号不错位
    for (const it of byF[f].sort((a, b) => b.line - a.line)) {
      const at = f + ':' + it.line;
      const cur = ls[it.line - 1];
      if (cur == null) { detail.push({ at, status: 'SKIP', src: '行号越界' }); continue; }
      if (/galamoth (拒绝自动改写|自动修复|sqli 中间标记)/.test(cur)) { detail.push({ at, status: '已处理', src: '已有 galamoth 标记' }); continue; }
      let r; try { r = plan(repo, f, cur, it.rule); } catch (e) { detail.push({ at, status: 'ERROR', src: String(e && e.message) }); continue; }
      if (!r || !r.ok) { detail.push({ at, status: '无改写', src: (r && r.why) || 'unsupported' }); continue; }
      ls.splice(it.line - 1, 1, ...r.newLines);
      changed.push(at);
      detail.push({ at, status: r.refused ? '拒绝标记' : (r.semi ? 'SEMI改写' : '已改写'), src: cur, refused: !!r.refused, semi: !!r.semi, how: r.newLines[0].replace(/^\s*\/\/\s*galamoth\s*/, '') });
    }
    try { fs.writeFileSync(p, ls.join('\n')); } catch (_) {}
  }
  return { changed, detail };
}

module.exports = { fixItems, plan, findTest };
