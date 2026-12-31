'use strict';
/**
 * apisig.js —— 衔接点②：--unit=class 出包时，附带「直接引用的接口 / DTO 签名（只读）」。
 *
 * 目的：按类出包省 Token，但 AI 修 bug 时容易为了让编译通过擅自改坏对外方法签名（加/删参数、
 * 改返回类型、改接口）。这里把「修复类自己 + 它 implements/extends 的接口 + 直接引用的业务类型」
 * 的 public 签名以只读附录放进 bundle，标 🔒READ-ONLY，让 AI 只调用、不改契约。
 *
 * v0.2.23-fix 真机重写（修上一版"附录只有空壳 interface"的 3 个 bug）：
 *   1) bundle 传入的 base 由文件名剥后缀猜得（UserDaoImpl.java → "UserDao"），未必等于类名。
 *      → 改【前缀匹配】：target 命中 name===target 或 name.startsWith(target)（UserDao 同时命中
 *      interface UserDao 与 class UserDaoImpl），排除 *Test/*Tests/*Spec/*IT。
 *   2) interface 里抽象方法无 public 修饰符，旧正则 ^\s*(public|protected) 全漏。
 *      → 每个文件先扫出"哪些行区间属于 interface 声明体"，interface 体内无修饰符的 `Ret name(...) ;` 也收。
 *   3) 命中实现类时，把它 implements/extends 的接口从全仓找出来一并列（契约在接口上）。
 *
 * 铁律：只读（fs.readFileSync），不写文件、不改 AST、不联网。仅 Java，行级正则，宁少列不误标。
 */
const fs = require('fs');
const path = require('path');

function uniq(a) { const s = [], seen = new Set(); for (const x of a) { if (x && !seen.has(x)) { seen.add(x); s.push(x); } } return s; }

function stripLiterals(line) {
  return line.replace(/"(\\.|[^"\\])*"/g, '""').replace(/'(\\.|[^'\\])*'/g, "''").replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '');
}

const JAVA_KW = new Set(['public','protected','private','static','final','abstract','default','synchronized','native','strictfp','volatile','transient','if','for','while','do','else','return','new','throw','throws','try','catch','finally','class','interface','enum','extends','implements','import','package','this','super','switch','case','break','continue','assert','instanceof','void']);

function typeWords(s) {
  const out = []; const re = /([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*<[^>]*>)?(\s*\[\])?/g; let m;
  while ((m = re.exec(s))) { const w = m[1]; if (JAVA_KW.has(w)) continue; if (/^[a-z]/.test(w) && !m[2]) continue; out.push((m[0] || '').trim()); }
  return out.filter(Boolean);
}

function listJava(repoRoot) {
  const res = []; const skip = new Set(['.git', '.galamoth', 'target', 'build', 'node_modules', '.idea', 'out']);
  (function walk(d) {
    let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const en of ents) { if (en.isDirectory()) { if (!skip.has(en.name)) walk(path.join(d, en.name)); } else if (en.isFile() && /\.java$/.test(en.name)) res.push(path.join(d, en.name)); }
  })(repoRoot);
  return res;
}

const TEST_RE = /(Test|Tests|Spec|IT)$/;

// 判断某行是不是"类型声明行"，返回 {kind,name,ext,impl} 或 null
function parseTypeDecl(l) {
  const m = l.match(/^\s*(?:public|protected|private|abstract|final|static|default|sealed|non-sealed|\s)*?(class|interface|enum|@interface|record)\s+([A-Za-z_$][\w$]*)/);
  if (!m) return null;
  const kindRaw = m[1];
  const name = m[2]; const after = l.slice(l.indexOf(name, m.index) + name.length);
  const kind = kindRaw === '@interface' ? 'interface' : kindRaw;
  const ext = (after.match(/extends\s+([A-Za-z_$][\w$<>(),.\s]*?)(?=\s+implements|\s*\{|\s*throws|\)|$)/) || [])[1];
  const impl = (after.match(/implements\s+([A-Za-z_$][\w$<>(),.\s]*?)(?=\s*\{|\s*throws|\)|$)/) || [])[1];
  // record 组件：record User(long id, String name, List<String> tags) { ... }
  let recordComps = null;
  if (kind === 'record') {
    const rm = after.match(/\(\s*([^)]*)\)/);
    if (rm) {
      recordComps = rm[1].split(',').map(s => s.trim()).filter(Boolean).map(c => {
        const cm = c.match(/([A-Za-z_$][\w$]*(?:\s*<[^>]*>)?(?:\s*\[\])?)\s+([A-Za-z_$][\w$]*)$/);
        return cm ? { type: cm[1].replace(/\s+/g, ' ').trim(), name: cm[2] } : null;
      }).filter(Boolean);
    }
  }
  return { kind, name, ext: (ext || '').trim(), impl: (impl || '').trim(), recordComps };
}

// 字段行：private String name; / public final int id = 1; / transient List<X> xs;
// 排除方法（含 '(' ）、类型声明、注解、import/package、局部变量（要求有访问/类型修饰或 = 处在本行声明）
function parseField(l) {
  if (!l || l.includes('(') || l.includes(')')) return null;
  if (/^(import|package|return|throw|new|assert)\b/.test(l)) return null;
  const m = l.match(/^\s*((?:public|private|protected|static|final|transient|volatile|sealed)\s+)+(?:static\s+|final\s+|transient\s+|volatile\s+)*([A-Za-z_$][\w$]*(?:\s*<[^>]*>)?(?:\s*\[\])?)\s+([A-Za-z_$][\w$]*)\s*(=|;)/);
  if (!m) return null;
  const type = m[2].replace(/\s+/g, ' ').trim(); const nm = m[3];
  if (JAVA_KW.has(type) || JAVA_KW.has(nm)) return null;
  return { type, name: nm };
}

// 判断/抽取方法签名。返回签名串或 null
function parseMethodSig(l) {
  // 必须含 名字(  ... ) 且以 ; 或 { 或 throws..{ 结尾
  if (!/\)\s*(\{|;|throws)/.test(l) && !/\)\s*$/.test(l)) {
    // 也可能签名跨行，行内只有 "Ret name(" —— 交给调用方拼接，这里宽松：含 "name(" 即可
  }
  const mm = l.match(/([A-Za-z_$][\w$]*(?:\s*<[^>]*>)?)\s+([A-Za-z_$][\w$]*)\s*\(/);
  if (!mm) return null;
  const ret = mm[1].replace(/\s*<.*/, '').trim();
  const mname = mm[2];
  if (JAVA_KW.has(mname) || JAVA_KW.has(ret)) return null;
  if (/^(if|for|while|return|new|throw|catch|switch|synchronized|assert|do|else|try|this|super|getClass|instanceof)$/.test(mname)) return null;
  // 排除赋值 / 构造调用 / new
  if (/=/.test(l.slice(0, l.indexOf('(')))) return null;
  if (/\bnew\s+$/.test(l.slice(0, mm.index))) return null;
  return mname;
}

/** 扫全仓：每个文件的类声明列表 + 每个类的 public 方法签名 */
function scanClasses(repoRoot) {
  const classes = [];
  for (const fp of listJava(repoRoot)) {
    let raw; try { raw = fs.readFileSync(fp, 'utf8'); } catch (e) { continue; }
    const rel = path.relative(repoRoot, fp);
    const lines = raw.split(/\r?\n/);
    // 1) 找所有类型声明行
    const decls = [];
    for (let i = 0; i < lines.length; i++) { const d = parseTypeDecl(stripLiterals(lines[i]).trim()); if (d) decls.push({ i, ...d }); }
    // 2) 每个 decl 的方法：从该行扫到下一个 decl 行（或文件尾），粗略按花括号配平找结束
    for (let k = 0; k < decls.length; k++) {
      const d = decls[k];
      const start = d.i; const end = (k + 1 < decls.length) ? decls[k + 1].i : lines.length;
      const methods = []; const fields = [];
      // record 组件直接作为字段
      if (d.recordComps) d.recordComps.forEach(rc => fields.push(rc));
      let depth = 0, seenOpen = false;
      for (let i = start; i < Math.min(end + 1, lines.length); i++) {
        const rawL = lines[i]; const l = stripLiterals(rawL).trim();
        if (i === start) { const o = (l.match(/\{/g) || []).length, c = (l.match(/\}/g) || []).length; depth += o - c; if (o) seenOpen = true; if (seenOpen && depth <= 0) break; continue; }
        // 类型声明嵌套（内部类）跳过——由外层循环单独收
        if (i !== start && parseTypeDecl(l)) continue;
        // 收集字段（仅在类/enum 体内；interface 的常量也算）
        if (seenOpen && depth >= 1) { const f = parseField(l); if (f && !fields.some(x => x.name === f.name)) fields.push(f); }
        const inIfaceBody = d.kind === 'interface' && seenOpen && depth >= 1;
        const hasMod = /^(public|protected)\b/.test(l) || /^(public|protected)\s+.*\b(abstract|synchronized|native|default)\b/.test(l) || /^(default|abstract)\s/.test(l);
        if ((hasMod || inIfaceBody) && l.includes('(')) {
          // 拼完整签名（到闭合 ')' 或行尾 { / ;）
          let sig = l; let j = i;
          const openP = (s) => (s.match(/\(/g) || []).length, closeP = (s) => (s.match(/\)/g) || []).length;
          while (openP(sig) > closeP(sig) && j - i < 2 && j + 1 < lines.length) sig += ' ' + stripLiterals(lines[++j]).trim();
          sig = sig.replace(/\s*\{\s*$/, '').replace(/\s*;\s*$/, '').replace(/\bthrows\b.*$/, '').replace(/\s*\{\s*\}.*$/, '').replace(/\s+/g, ' ').trim();
          const pi = sig.indexOf('('), last = sig.lastIndexOf(')');
          if (pi > 0 && last > pi) sig = sig.slice(0, last + 1);
          // 若是 constructor（签名=类名(...)）保留，否则要求有返回类型段
          const m2 = sig.match(/^(.*?)\s+([A-Za-z_$][\w$]*)\s*\(/);
          if (m2 && !/=/.test(sig) && !/^\s*(public|protected|private)\s+(static\s+|final\s+)*(class|interface|enum)\b/.test(sig)) {
            if (!methods.includes(sig) && methods.length < 60) methods.push(sig);
          }
        }
        // 深度
        const o = (l.match(/\{/g) || []).length, c = (l.match(/\}/g) || []).length; depth += o - c;
        if (o) seenOpen = true;
        if (seenOpen && depth <= 0 && l.includes('}')) break;
      }
      classes.push({ name: d.name, kind: d.kind, file: rel, line: start + 1, extends: d.ext, implements: d.impl, methods, fields });
    }
  }
  return classes;
}

function collectApiSignatures(repoRoot, classNames) {
  const targets = (classNames || []).filter(Boolean);
  const all = scanClasses(repoRoot);
  const byName = new Map(); for (const c of all) if (!byName.has(c.name)) byName.set(c.name, c);

  const matched = []; const seen = new Set();
  const consider = (c) => { if (c && !seen.has(c.name) && !TEST_RE.test(c.name)) { seen.add(c.name); matched.push(c); return true; } return false; };

  if (!targets.length) { all.forEach(c => consider(c)); }
  else {
    for (const t of targets) {
      const bare = t.endsWith('Impl') ? t.slice(0, -4) : t;
      for (const c of all) { if (TEST_RE.test(c.name)) continue; if (c.name === t || c.name === bare || c.name.startsWith(t) || c.name === t + 'Impl') consider(c); }
    }
    // 拉入 implements/extends 的接口
    const extra = [];
    for (const c of matched) for (const sup of [c.implements, c.extends].filter(Boolean))
      for (const p of sup.split(/[,\s]+/).map(s => s.replace(/<.*/, '').trim()).filter(Boolean))
        if (!JAVA_KW.has(p) && byName.has(p)) extra.push(byName.get(p));
    extra.forEach(consider);
  }

  const ref = new Set();
  for (const c of matched) {
    (c.methods || []).forEach(m => { typeWords(m).forEach(t => ref.add(t)); });
    typeWords(c.extends || '').forEach(t => ref.add(t)); typeWords(c.implements || '').forEach(t => ref.add(t));
  }
  const JDK = new Set(['String','Object','Integer','Long','Boolean','Double','Float','Short','Byte','Character','Void','List','Map','Set','ArrayList','HashMap','HashSet','LinkedHashMap','LinkedHashSet','Date','LocalDate','LocalDateTime','ZonedDateTime','Instant','Optional','OptionalInt','OptionalLong','Exception','RuntimeException','Throwable','Error','Class','Thread','Runnable','Callable','Future','CompletableFuture','StringBuilder','StringBuffer','BigDecimal','BigInteger','Collection','Collections','Iterator','Iterable','Comparable','Comparator','Serializable','Cloneable','Stream','Function','Predicate','Consumer','Supplier','BiFunction','Connection','Statement','PreparedStatement','CallableStatement','ResultSet','ResultSetMetaData','DriverManager','DataSource','SQLException','Logger','LoggerFactory','Override','Deprecated','SuppressWarnings','SafeVarargs','FunctionalInterface']);
  const referencedTypes = uniq([...ref].filter(t => !JDK.has(t) && !/^[a-z]/.test(t))).sort();

  // DTO 字段展开：被引用的业务类型若在仓内找得到且是 class/record/enum，把它的字段（名+类型）一并只读列出
  const byNameAll = byName;
  const dtos = [];
  for (const t of referencedTypes) {
    const c = byNameAll.get(t);
    if (!c) continue;
    if (!/^(class|record|enum)$/.test(c.kind)) continue;
    if (TEST_RE.test(c.name)) continue;
    const fl = (c.fields || []).filter(f => f && f.name);
    dtos.push({ name: c.name, kind: c.kind, file: c.file, line: c.line, fields: fl });
  }

  return { classes: matched.map(c => ({ name: c.name, kind: c.kind, file: c.file, line: c.line, extends: c.extends, implements: c.implements, methods: uniq(c.methods), fields: c.fields || [], readOnly: true })), referencedTypes, dtos };
}

function renderApiAppendix(repoRoot, classNames) {
  let r; try { r = collectApiSignatures(repoRoot, classNames); } catch (e) { r = { classes: [], referencedTypes: [], dtos: [] }; }
  const L = ['_以下是修复类**自己 + 它实现的接口 + 直接引用的业务类型（含 DTO 字段）**签名。AI 修复：**只能按这些签名/字段调用，禁止增/删/改名参数、禁止改返回类型、禁止改字段类型、禁止改接口方法、禁止给 DTO 增删字段**。必须改契约=方向错了，输出 `CANNOT_FIX_SAFELY`。_', ''];
  if (!r.classes.length) L.push('（未抽到相关类签名——可能在别处或接口注入。按现有代码保守修复，勿臆造签名。）');
  for (const c of r.classes) {
    L.push('### `' + c.kind + ' ' + c.name + '` @ ' + c.file + ':' + c.line + '  🔒READ-ONLY');
    const hdr = [c.extends && 'extends ' + c.extends, c.implements && 'implements ' + c.implements].filter(Boolean).join(' ');
    if (hdr) L.push('- ' + hdr);
    if (c.methods.length) { L.push('- public 方法签名：'); c.methods.forEach(m => L.push('  - `' + m + '`')); }
    else L.push('- （未抽到方法——空接口/标记接口或方法在父接口，勿臆造）');
    if (c.fields && c.fields.length) { L.push('- 字段（🔒只读，勿改类型/名）：'); c.fields.forEach(f => L.push('  - `' + f.type + ' ' + f.name + '`')); }
    L.push('');
  }
  // DTO 字段附录：直接引用的业务类型，展开字段
  if (r.dtos && r.dtos.length) {
    L.push('## DTO / 业务类型字段附录（🔒 READ-ONLY）');
    for (const d of r.dtos) {
      L.push('### `' + d.kind + ' ' + d.name + '` @ ' + d.file + ':' + d.line + '  🔒READ-ONLY');
      if (d.fields.length) d.fields.forEach(f => L.push('  - `' + f.type + ' ' + f.name + '`'));
      else L.push('  - （未抽到字段——字段在父类或用 Lombok 生成，勿臆造 getter 名）');
    }
    L.push('');
  }
  if (r.referencedTypes.length) L.push('**直接引用的业务类型（只读，勿改契约）**：' + r.referencedTypes.map(t => '`' + t + '`').join(' '));
  return { md: L.join('\n'), data: r };
}

module.exports = { collectApiSignatures, renderApiAppendix, stripLiterals };
