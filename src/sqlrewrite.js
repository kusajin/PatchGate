'use strict';
// ============================================================================
// v0.2.21 跨行 SQL 参数化改写（builtin 确定性，不联网、不猜语义）
// 只处理"形态完全识别"的多行 Java 拼接；识别不了 → refuse（原行一字不动，verify 复扫仍报，CI 仍拦）
// 安全不变量（与 fixer.js 一致）：
//   ① 只改本模块识别出的 assign / createStatement / execute 三行，其他行不碰
//   ② 必须有同名 *Test.java 且含 assert（findTest）才动手
//   ③ 改写后必须消除所有 `"..." + 变量` 拼接，否则 verify 复扫仍会命中 → 自动回滚
// 典型输入：
//     String q = "select * from users where name='" + name + "' and age=" + age;
//     Statement st = c.createStatement();
//     ResultSet rs = st.executeQuery(q);
// 典型输出：
//     // galamoth 自动修复 v0.2.21：sqli 拼接 → PreparedStatement 参数化（q，2 个绑定变量）
//     PreparedStatement st = c.prepareStatement("select * from users where name=? and age=?");
//     st.setObject(1, name);
//     st.setObject(2, age);
//     ResultSet rs = st.executeQuery();
// ============================================================================
const fs = require('fs');
const path = require('path');
const { findTest } = require('./fixer');

const SQLKW = /(?:select|insert|update|delete|drop|alter|truncate|union|from|where|join|into)\s/i;

// 生成的代码使用未限定类型 PreparedStatement；无 import 时会产生编译错误，必须拒绝改写
function hasPreparedStatementType(lines) {
  return lines.some(l => /^\s*import\s+java\.sql\.(?:\*|PreparedStatement)\s*;/.test(l) || /^\s*package\s+java\.sql\s*;/.test(l));
}

// 把 RHS 拆成交替的 字面量 / 变量 片段。返回 null 表示"识别不了，拒绝改写"
function tokenizeRhs(rhs) {
  const frags = [];
  const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([A-Za-z_$][\w.$]*)/g;
  let m, pos = 0;
  const skipWords = new Set(['true', 'false', 'null', 'new', 'instanceof', 'return']);
  while ((m = re.exec(rhs)) !== null) {
    if (m.index > pos) {
      const between = rhs.slice(pos, m.index).trim();
      if (between && !/^\+*$/.test(between.replace(/\s/g, ''))) {
        // 中间有非 + 的非空内容（如方法调用、括号表达式）→ 识别不了
        // 允许形如  + 变量.toString() 已被前面的标识符分支吃掉一部分；这里保守 refuse
        if (!/^\+/.test(between) && between !== '') return null;
      }
    }
    if (m[1] !== undefined || m[2] !== undefined) {
      const lit = (m[1] !== undefined ? m[1] : m[2]).replace(/\\"/g, '"').replace(/\\'/g, "'");
      if (frags.length && frags[frags.length - 1].t === 'lit') frags[frags.length - 1].v += lit;
      else frags.push({ t: 'lit', v: lit });
    } else {
      const id = m[3];
      if (skipWords.has(id)) {
        // 当字面量处理不了 → refuse
        return null;
      }
      if (frags.length === 0) return null; // 以变量开头 → 无法参数化首段
      // 若前一个 frag 是变量，说明 "v1 v2" 相邻（不可能来自 + 拼接）→ refuse
      frags.push({ t: 'var', v: id });
    }
    pos = m.index + m[0].length;
  }
  // 末尾残留
  const tail = rhs.slice(pos).trim();
  if (tail && tail !== '+' && !/^\+\s*$/.test(tail)) {
    // 末尾还有非空白非 + 内容（比如 .toString()）→ 通过（toString 已作标识符吃），其他 refuse
    if (!/^(\.[A-Za-z_$]\w*\s*\(\s*\)\s*)+$/.test(tail)) return null;
  }
  // 规则：必须以字面量开头、至少有 1 个变量、至少 2 段
  if (frags.length < 2 || frags[0].t !== 'lit') return null;
  if (!frags.some(f => f.t === 'var')) return null;
  // 相邻两个 var（中间无字面量）在本 tokenizer 下不会发生（re 只会匹配一种），跳过
  return frags;
}

// 组合成带 ? 占位的 SQL；同时校验它确实像 SQL
// 统计字符串里未转义的单引号个数（用于判断某端引号是不是"包裹变量的开/合引号"）
function oddQuote(s) { let n = 0; for (let i = 0; i < s.length; i++) { if (s[i] === "'" && (i === 0 || s[i-1] !== '\\')) n++; } return n % 2 === 1; }

function combineSql(frags) {
  // 关键修复(v0.2.23)：变量若被相邻字面量的单引号包裹（如 name='" + name + "'），
  // 必须剥掉那对引号，让占位符是裸 ?。否则生成 name='?' —— JDBC 里 '?' 是字符串
  // 字面量不是参数，setObject 的绑定序号会错位 → 运行时 "Parameter index out of range"。
  const fs = frags.map(f => ({ t: f.t, v: f.v }));
  for (let i = 0; i < fs.length; i++) {
    if (fs[i].t !== 'var') continue;
    const p = i > 0 ? fs[i - 1] : null;
    const n = i < fs.length - 1 ? fs[i + 1] : null;
    // 前一个字面量以 ' 结尾且整体引号为奇数 → 这个尾部 ' 是开引号，剥掉
    if (p && p.t === 'lit' && /'$/.test(p.v) && oddQuote(p.v)) p.v = p.v.replace(/'$/, '');
    // 后一个字面量以 ' 开头且整体引号为奇数 → 这个头部 ' 是合引号，剥掉
    if (n && n.t === 'lit' && /^'/.test(n.v) && oddQuote(n.v)) n.v = n.v.replace(/^'/, '');
  }
  let sql = '', vars = [];
  for (const f of fs) {
    if (f.t === 'lit') sql += f.v;
    else { sql += '?'; vars.push(f.v); }
  }
  if (!SQLKW.test(sql)) return null;
  // 安全：组合后 SQL 里不允许还有未转义引号失衡（粗略）→ 要求引号成对
  const q = (sql.match(/'/g) || []).length;
  if (q % 2 !== 0) return null; // 引号奇数 → 可能把字符串边界搞错，拒绝
  return { sql, vars };
}

/**
 * 计划一次跨行改写。
 * @returns {ok:true, edits:[{idx,lines}], meta} | {ok:false, why}
 *   idx = 行数组下标（0-based）
 */
function planCrossLine(lines, lineNo, ruleId) {
  if (!/sqli/.test(ruleId || '')) return { ok: false, why: 'not-sqli' };
  const aIdx = lineNo - 1;
  const aLine = lines[aIdx];
  if (aLine == null) return { ok: false, why: '行号越界' };
  if (/galamoth\s*(自动修复|拒绝自动改写)/.test(aLine)) return { ok: false, why: '已标记' };
  if (!hasPreparedStatementType(lines)) return { ok: false, why: '缺少 java.sql.PreparedStatement 导入，拒绝生成未限定类型' };
  // 只处理"整行是一条 String 赋值语句"（不是多语句同行 → 那是单行情形，builtin 保持拒绝）
  const am = /^(\s*)(?:final\s+)?String\s+([A-Za-z_$]\w*)\s*=\s*(.+?)\s*;\s*$/.exec(aLine);
  if (!am) return { ok: false, why: '非独立 String 赋值行（多行改写只认独占一行的赋值）' };
  const indent = am[1], qvar = am[2], rhs = am[3];
  if (!/"[^"]*"/.test(rhs)) return { ok: false, why: '右值无字符串字面量' };
  const frags = tokenizeRhs(rhs);
  if (!frags) return { ok: false, why: '右值形态识别不了（方法调用/嵌套等），拒绝改写' };
  const c = combineSql(frags);
  if (!c) return { ok: false, why: '组合后不像 SQL 或引号失衡，拒绝改写' };

  // 向后找 sink： <simpleStmtVar>.execute(Query|Update)?(<qvar>)
  // 只允许简单标识符：this.st / obj.st 等带接收者前缀会生成非法 `PreparedStatement this.st = ...`
  const qv = qvar.replace(/\$/g, '\\$');
  const W = 6;
  const windowLines = lines.slice(aIdx, Math.min(lines.length, aIdx + W + 1));
  if (windowLines.some(l => new RegExp('[A-Za-z_$][\\w$]*\\.[A-Za-z_$][\\w$]*\\.\\s*(?:executeQuery|executeUpdate|execute)\\s*\\(\\s*' + qv + '\\s*\\)').test(l))) {
    return { ok: false, why: 'sink 含接收者前缀（如 this.st）或未找到 <stmt> = <conn>.createStatement()，builtin 拒绝改写（避免非法 PreparedStatement 声明）' };
  }
  let sink = null;
  for (let j = aIdx; j < Math.min(lines.length, aIdx + W + 1); j++) {
    const sm = new RegExp('([A-Za-z_$][\\w$]*)\\.\\s*(executeQuery|executeUpdate|execute)\\s*\\(\\s*' + qv + '\\s*\\)').exec(lines[j]);
    if (sm) { sink = { idx: j, stmt: sm[1], method: sm[2] }; break; }
  }
  if (!sink) return { ok: false, why: '后续 6 行内未找到 ' + qvar + ' 的单参 execute/executeQuery/executeUpdate' };
  if (sink.idx === aIdx) return { ok: false, why: 'sink 与赋值同行=单行形态，builtin 不跨行改写（交 AI/人工）' };

  // 找 createStatement 声明行： <stmtVar> = <conn>.createStatement()  （在 aIdx..sink.idx 之间）
  let decl = null;
  for (let j = aIdx; j <= Math.min(sink.idx, aIdx + W); j++) {
    const dm = new RegExp('([A-Za-z_$][\\w$]*)\\s*=\\s*([A-Za-z_$][\\w.$]*)\\.\\s*createStatement\\s*\\(\\s*\\)').exec(lines[j]);
    if (dm && dm[1] === sink.stmt) { decl = { idx: j, conn: dm[2] }; break; }
  }
  // 允许 createStatement 与 sink 同行拆分不了的情形 → 必须找到 decl 才改（否则 Statement 变量来源不明，拒绝）
  if (!decl) return { ok: false, why: '未找到 ' + sink.stmt + ' = xxx.createStatement() 声明，拒绝（不猜连接来源）' };

  // 生成改写
  const edits = [];
  // ① 赋值行 → 注释（消除 `"..." + 变量`，这是复扫干净的关键）
  edits.push({ idx: aIdx, lines: [indent + '// galamoth 自动修复 v0.2.21：sqli 拼接 → PreparedStatement 参数化（原变量 ' + qvar + '，' + c.vars.length + ' 个绑定变量；原 SQL 结构已脱敏）'] });
  // ② createStatement 行 → prepareStatement + setObject（保持同一变量名 stmt，类型升为 PreparedStatement）
  const dIndent = (lines[decl.idx].match(/^\s*/) || [''])[0];
  const stmtLines = [dIndent + 'PreparedStatement ' + sink.stmt + ' = ' + decl.conn + '.prepareStatement(' + JSON.stringify(c.sql) + ');'];
  for (let k = 0; k < c.vars.length; k++) stmtLines.push(dIndent + sink.stmt + '.setObject(' + (k + 1) + ', ' + c.vars[k] + ');');
  edits.push({ idx: decl.idx, lines: stmtLines });
  // ③ sink 行： executeX(q) → executeX()
  const sinkLine = lines[sink.idx].replace(new RegExp('(\\.' + sink.method + ')\\s*\\(\\s*' + qvar.replace(/\$/g, '\\$') + '\\s*\\)'), '$1()');
  edits.push({ idx: sink.idx, lines: [sinkLine] });

  // 跨行校验：赋值行与 sink 行必须不同（否则是单行形态）
  if (sink.idx === aIdx) return { ok: false, why: '单行形态，builtin 不造假绿改写' };

  return { ok: true, edits, meta: { qvar, stmt: sink.stmt, nvars: c.vars.length, sql: c.sql } };
}

/**
 * 对仓库某文件的某条 sqli finding 行尝试改写并落盘。
 * @returns {changed:boolean, detail:string, meta?:object}
 */
function rewriteFile(repoRoot, rel, lineNo, ruleId) {
  const abs = path.join(repoRoot, rel);
  if (!findTest(repoRoot, rel)) return { changed: false, detail: '无 *Test.java 测试兜底，拒绝改写' };
  // 测试文件自身不修
  if (/(^|\/)(src\/test|test|tests|spec)[\/$]/.test(rel) || /Test\.(java|kt|scala|groovy)$/.test(rel)) return { changed: false, detail: '测试文件不改写' };
  let lines; try { lines = fs.readFileSync(abs, 'utf8').split('\n'); } catch (e) { return { changed: false, detail: '读取失败' }; }
  const pl = planCrossLine(lines, lineNo, ruleId || 'sqli-concat');
  if (!pl.ok) return { changed: false, detail: pl.why };
  // 备份（与 fixer 同一目录；已存在则不覆盖，保住"最初原文"）
  const bakDir = path.join(repoRoot, '.galamoth', 'apply-backup');
  const bak = path.join(bakDir, rel.replace(/\//g, '__'));
  try { if (!fs.existsSync(bak)) { fs.mkdirSync(bakDir, { recursive: true }); fs.writeFileSync(bak, lines.join('\n')); } } catch (_) {}
  // 倒序 splice，保证大行号先改
  for (const e of pl.edits.sort((x, y) => y.idx - x.idx)) lines.splice(e.idx, 1, ...e.lines);
  try { fs.writeFileSync(abs, lines.join('\n')); } catch (e2) { return { changed: false, detail: '写回失败' }; }
  return { changed: true, detail: '跨行参数化改写完成', meta: pl.meta };
}

module.exports = { planCrossLine, rewriteFile, tokenizeRhs, combineSql };
