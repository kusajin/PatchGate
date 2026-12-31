'use strict';
/**
 * scan.js —— W1 核心：git ls-files → realpath 围栏 → 逐文件多轴匹配 → classify → finding[]。
 * 关进笼子的依赖：本文件只认 git(ls-files) 与 fs，不认任何 SAST 引擎（适配器在 v0.2）。
 * v0.1 检测档 = 档2 内置正则（coverage.sast=DEGRADED，recall~60%），不装成 OK。
 *
 * 关键不变量：
 *  - 只扫 git 跟踪文件（git ls-files），天然尊重 .gitignore；
 *  - 符号链接：跳过并计数（用例8），绝不跟随读 /etc/passwd；
 *  - secret 指纹化：evidence 只保留 前4后2 + sha256 前8，普通代码行由 report 层按需输出；
 *  - CVE：rule.pattern==="__cve_table_lookup__" 时走依赖解析 + cve_table 比对，不走正则。
 */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const minimatch = require('./minimatch-lite').minimatch;
const { loadRules, classifyHit, matchAny } = require('./classify');
const { hashRulesDir } = require('./g0');

const SINK_RULE_IDS = new Set(['sqli-concat', 'xxe', 'deserialization']); // 类级 test-backed 升级只对这批生效

function sh(cmd, cwd) {
  try { return execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).toString(); }
  catch (e) { return null; }
}

function fingerprint(secret) {
  const h = crypto.createHash('sha256').update(secret).digest('hex').slice(0, 8);
  if (secret.length <= 6) return 'sha256:' + h;
  return secret.slice(0, 4) + '…' + secret.slice(-2) + '(sha256:' + h + ')';
}

// 建 test 索引：文件 basename 前缀 -> 是否有 *Test/*Tests/*Spec 且含 assert
function buildTestIndex(trackedFiles, repoRoot) {
  const idx = new Set();
  for (const rel of trackedFiles) {
    const b = path.basename(rel);
    const m = b.match(/^(.+?)(Test|Tests|Spec|_test|_spec)\.(java|kt|scala|groovy)$/);
    if (!m) continue;
    const cls = m[1];
    try {
      const txt = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      if (/assert/.test(txt)) {
        idx.add(cls);                                   // 原始前缀，如 UserDao（来自 UserDaoTest）
        idx.add(cls.replace(/(Dao|Repository|Repo|Impl|Service|Controller|Client)$/, '')); // 去角色后缀，如 User
      }
    } catch (e) {}
  }
  return idx; // set of class-name prefixes (both raw and suffix-stripped) that have an asserting test
}

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

// 从 pom.xml / build.gradle 抽 (ecosystem, group:artifact, version)
function parseMavenDeps(xml) {
  const deps = [];
  const depRe = /<dependency>\s*<groupId>([^<]+)<\/groupId>\s*<artifactId>([^<]+)<\/artifactId>(?:\s*<version>([^<]+)<\/version>)?/g;
  let m;
  while ((m = depRe.exec(xml))) deps.push({ eco: 'maven', ga: m[1] + ':' + m[2], ver: m[3] || null });
  // 也抓 dependencyManagement / parent 里 version 属性引用 ${...}：ver 记为 null（无法静态解析→标 unknown）
  return deps;
}
function parseGradleDeps(txt) {
  const deps = [];
  const re = /(?:implementation|api|compile|runtimeOnly|testImplementation)\s+["']([^:"']+):([^:"']+):([^"']+)["']/g;
  let m;
  while ((m = re.exec(txt))) deps.push({ eco: 'maven', ga: m[1] + ':' + m[2], ver: m[3] });
  return deps;
}
// npm package.json：只认精确版本（^/~/range 不报，避免无锁文件时误报）
function parseNpmDeps(txt) {
  let j; try { j = JSON.parse(txt); } catch (e) { return []; }
  const deps = [], seen = new Set();
  const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
  for (const sec of sections) {
    const obj = j && j[sec];
    if (!obj || typeof obj !== 'object') continue;
    for (const [name, range] of Object.entries(obj)) {
      const m = /^v?=?\s*(\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?)\s*$/.exec(String(range == null ? '' : range).trim());
      if (!m) continue;
      const k = name + '@' + m[1];
      if (seen.has(k)) continue;
      seen.add(k);
      deps.push({ eco: 'npm', ga: name, ver: m[1] });
    }
  }
  return deps;
}
// requirements.txt：只认 == 精确锁定
function parseRequirementsDeps(txt) {
  const deps = [];
  for (const line of txt.split(/\r?\n/)) {
    const l = line.trim();
    if (!l || l.startsWith('#') || l.startsWith('-')) continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*==\s*(\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?)/.exec(l);
    if (m) deps.push({ eco: 'pypi', ga: m[1].toLowerCase(), ver: m[2] });
  }
  return deps;
}
// go.mod：require 块 / 单行 require 的 vX.Y.Z
function parseGoModDeps(txt) {
  const deps = [];
  let inReq = false;
  for (const line of txt.split(/\r?\n/)) {
    const l = line.trim();
    if (/^require\s*\(/.test(l)) { inReq = true; continue; }
    if (inReq && l === ')') { inReq = false; continue; }
    const single = /^require\s+/.test(l);
    if (!inReq && !single) continue;
    const m = /^(?:require\s+)?([^\s/]+(?:\/[^\s]+)?)\s+v(\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?)/.exec(l);
    if (m) deps.push({ eco: 'golang', ga: m[1], ver: m[2] });
  }
  return deps;
}
const CVE_PARSERS = [
  { re: /pom\.xml$/i, parse: parseMavenDeps },
  { re: /\.gradle$/i, parse: parseGradleDeps },
  { re: /(^|\/)package\.json$/i, parse: parseNpmDeps },
  { re: /(^|\/)requirements\.txt$/i, parse: parseRequirementsDeps },
  { re: /(^|\/)go\.mod$/i, parse: parseGoModDeps },
];

function semverLess(a, b) {
  const pa = a.split('.').map(x => parseInt(x, 10) || 0);
  const pb = b.split('.').map(x => parseInt(x, 10) || 0);
  const L = Math.max(pa.length, pb.length);
  for (let i = 0; i < L; i++) if ((pa[i] || 0) < (pb[i] || 0)) return true; else if ((pa[i] || 0) > (pb[i] || 0)) return false;
  return false;
}

/**
 * @param {string} repoRoot
 * @param {object} opts { rulesDir, suppressSet:Set<"ruleId@rel">, json, withEvidence, trustRepo }
 */
// ===== v0.2.17 检出率增强：主循环【之后】调用，绝不往循环里插代码 =====
// 只补充 v0.1 正则漏掉的：① 高熵字面量密钥（不看变量名）② 拼接 sink（execute 之外的 query/exec/prepareStatement…）
// 去重规则：v0.1 已在该 ruleId@file:line 报过 → 跳过；evidence 一律脱敏（enhance.js 保证）。
function applyEnhance(repoRoot, tracked, findings, opts) {
  const enhanceOn = !(opts && opts.noEnhance) && process.env.GALAMOTH_NO_ENHANCE !== '1';
  if (!enhanceOn) return { on: false, added: 0 };
  let E;
  try { E = require('./enhance'); } catch (e) { return { on: true, added: 0, err: String(e.message) }; }
  const have = new Set();
  for (const f of findings) have.add(f.ruleId + '@' + f.file + ':' + (f.line || 0));
  const extOk = /\.(java|kt|scala|groovy|ts|js|vue|go|rs|py)$/i;
  let added = 0;
  for (const rel of tracked) {
    if (!extOk.test(rel)) continue;
    if (/(^|\/)(src\/test|test|tests|spec)[\/$]/.test(rel) || /Test\.(java|kt|scala|groovy)$/.test(rel)) continue; // 测试代码不报
    const abs = path.join(repoRoot, rel);
    let buf; try { buf = fs.readFileSync(abs); } catch (e) { continue; }
    if (isBinary(buf)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let a; try { a = E.analyzeLineRel(line); } catch (e) { a = null; }
      // v0.2.18：单行没命中 → 试 StringBuilder 跨行拼接（返回它自己的命中行号）
      let sbHit = null, sbLineNo = 0;
      if (!a) { try { sbHit = E.detectSbJoin(lines, i); } catch (e) { sbHit = null; } if (sbHit) { a = { kind: 'sqli-sb', ev: sbHit.ev }; sbLineNo = sbHit.lineNo; } }
      if (!a) continue;
      let ruleId, disposition, severity, blocking, redacted = false, warnOnly = false;
      if (a.kind === 'high-entropy') { ruleId = 'secret-entropy'; disposition = 'LEAK'; severity = 'CRITICAL'; blocking = true; redacted = true; }
      else if (a.kind === 'sqli-sink') { ruleId = 'sqli-concat'; disposition = 'NO_RED_BASELINE'; severity = 'HIGH'; blocking = false; }
      else if (a.kind === 'sqli-sb') { ruleId = 'sqli-concat'; disposition = 'NO_RED_BASELINE'; severity = 'HIGH'; blocking = false; }
      else if (a.kind === 'injection-sink') { ruleId = 'cmdi-concat'; disposition = 'NO_RED_BASELINE'; severity = 'HIGH'; blocking = false; }
      else if (a.kind === 'log-injection') { ruleId = 'log-injection'; disposition = 'STYLE'; severity = 'LOW'; blocking = false; warnOnly = true; }
      else continue;
      const lineno = sbLineNo || (i + 1);
      const key = ruleId + '@' + rel + ':' + lineno;
      if (have.has(key)) continue;
      have.add(key);
      findings.push({
        ruleId, file: rel, line: lineno, disposition, context: 'enhance-' + a.kind, severity,
        blocking, redacted, warnOnly, evidence: a.ev, via: 'enhance-v0.2.17',
        v0_1_behavior: 'enhanced-heuristic recall+'
      });
      added++;
    }
  }
  return { on: true, added };
}

function scanRepo(repoRoot, opts = {}) {
  const rulesDir = opts.rulesDir || (process.env.GALAMOTH_RULES_DIR ? path.resolve(__dirname, '..', process.env.GALAMOTH_RULES_DIR) : path.join(__dirname, '..', 'rules'));
  const rules = loadRules(rulesDir);
  const rulesRaw = JSON.parse(fs.readFileSync(path.join(rulesDir, 'common', 'cve.json'), 'utf8'));
  const cveTable = rulesRaw.cve_table || [];
  const cveStaleDays = rulesRaw.stale_after_days || 90;
  const snapshotDate = rulesRaw['snapshot-date'];

  // 24 RULES_TAMPERED：规则目录聚合 sha256 必须与 _meta/rules.lock 一致，否则一切判定不可信
  try {
    const { digest } = hashRulesDir(rulesDir);
    const locked = fs.readFileSync(path.join(rulesDir, '_meta', 'rules.lock'), 'utf8').trim();
    if (locked && locked !== digest) {
      return { verdict: 'BLOCK', exitCode: 24, failureClass: 'RULES_TAMPERED', scanRoot: repoRoot,
        coverage: { g0: 'NOT_SCANNED', secrets: 'NOT_SCANNED', sast: 'NOT_SCANNED', deps: 'NOT_SCANNED', test_reach: 'NOT_SCANNED' },
        findings: [], stats: { scanned: 0, tracked: 0, symlinksSkipped: 0, binariesSkipped: 0, unreadable: 0, byExt: {} },
        cveStale: false, snapshotDate, counts: {} };
    }
  } catch (e) { /* lock 缺失不阻断 v0.1，仅 G0 强校 */ }

  const trackedRaw = sh('git ls-files -z', repoRoot);
  const tracked = trackedRaw ? trackedRaw.split('\0').filter(Boolean) : [];

  const testIndex = buildTestIndex(tracked, repoRoot);
  const findings = [];
  let scanned = 0, symlinksSkipped = 0, binariesSkipped = 0, unreadable = 0;
  const byExt = {};

  // 维度覆盖：v0.1 全部走内置正则/静态表 → DEGRADED（不装 OK）；g0 已 OK；数据流未做 → NOT_SCANNED
  const coverage = { g0: 'OK', secrets: 'DEGRADED', sast: 'DEGRADED', deps: 'DEGRADED', test_reach: 'NOT_SCANNED' };

  // CVE 快照新鲜度
  let cveStale = false;
  if (snapshotDate) {
    const days = (Date.now() - new Date(snapshotDate).getTime()) / 86400000;
    cveStale = days > cveStaleDays;
  }

  const suppressSet = opts.suppressSet || (function(){const p=require('path').join(repoRoot,'.galamoth','suppress.json');const S=new Set();try{const a=JSON.parse(require('fs').readFileSync(p,'utf8'));const now=Date.now();for(const e of a){if(!e.expires||e.expires>now)S.add(e.rule+(e.file?'@'+e.file:''));}}catch(_){}return S;})();

  for (const rel of tracked) {
    // v0.2.21：工具自身目录（备份/ bundles/ 报告）不参与扫描，避免备份里的旧代码被当成新漏洞
    if (/^\.galamoth\//.test(rel) || /^reports\//.test(rel)) continue;
    const abs = path.join(repoRoot, rel);
    // realpath 围栏：符号链接跳过并计数（用例8）
    let st;
    try { st = fs.lstatSync(abs); } catch (e) { unreadable++; continue; }
    if (st.isSymbolicLink()) { symlinksSkipped++; findings.push(makeSkipFinding(rel, 'symlink')); continue; }
    if (!st.isFile()) continue;
    const ext = path.extname(rel).toLowerCase();
    byExt[ext] = (byExt[ext] || 0) + 1;

    let buf;
    try { buf = fs.readFileSync(abs); } catch (e) { unreadable++; continue; }
    if (isBinary(buf)) { binariesSkipped++; continue; }
    const content = buf.toString('utf8');
    const lines = content.split(/\r?\n/);
    scanned++;

    // 适用规则集：common + lang[ext]
    // special（build-plugin.json 的 SUSPICIOUS_BUILD）由 G0 深查层处理（命中即 exit 23），
    // 不进常规 finding 流：其归宿不在 7 类之内，若漏进正则通道会 defaultBlocking=false 造成假绿。
    const applicable = [];
    for (const r of rules.common) if (ruleApplies(r, rel)) applicable.push(r);
    const langKey = ext.replace('.', '');
    if (rules.lang[langKey]) for (const r of rules.lang[langKey]) if (ruleApplies(r, rel)) applicable.push(r);

    // CVE 特殊通道：依赖清单文件（Maven/Gradle/npm/pip/Go，按 ecosystem 对齐 cve_table）
    const cveParser = CVE_PARSERS.find(p => p.re.test(rel));
    if (cveParser) {
      const deps = cveParser.parse(content);
      for (const d of deps) {
        for (const c of cveTable) {
          if (c.ecosystem && c.ecosystem !== d.eco) continue;
          if (c.artifact !== d.ga || !d.ver || !semverLess(d.ver, c.vulnerable_below)) continue;
          const cls = classifyHit({ id: 'cve-dependency', base_disposition: 'CVE_DEPENDENCY', severity: 'HIGH', scenario_override: [] }, rel, suppressSet);
          if (cls.disposition === 'SUPPRESSED') continue; // 尊重 .galamoth/suppress.json
          findings.push({
            ruleId: 'cve-dependency', cve: c.cve, artifact: d.ga, version: d.ver, fixedIn: c.vulnerable_below,
            file: rel, line: lineOf(content, d.eco === 'npm' ? '"' + d.ga + '"' : d.ga), disposition: 'CVE_DEPENDENCY', context: 'deps',
            severity: 'HIGH', blocking: true, redacted: true,
            evidence: d.ga + ':' + d.ver + '  < ' + c.vulnerable_below + '  (' + c.cve + (cveStale ? ',CVE表已过90天→WARN' : '') + ')',
            v0_1_behavior: '给升级草稿，不自动改', cveStale
          });
        }
      }
    }

    // 正则通道
    for (const r of applicable) {
      if (r.pattern === '__cve_table_lookup__' || r.pattern === '__scenario_marker__') continue; // 哨兵，非文本规则
      let re;
      try { let p=r.pattern, fl='m'; if (/^\(\?i\)/.test(p)) { fl+='i'; p=p.replace(/^\(\?i\)/,''); } p=p.replace(/\(\?i\)/g,''); re = new RegExp(p, fl); } catch (e) { findings.push({ruleId:r.id,file:rel,line:0,disposition:'CLASSIFIER_BUG',blocking:false,context:'regex-error',severity:'LOW',evidence:String(e.message).slice(0,120),redacted:true}); continue; }
      const winReported = new Set(); // 每规则每文件：窗口命中按 sink 行去重，避免同一 sink 反复报
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let via = null;
        if (re.test(line)) {
          via = 'regex:single-line';
        } else if (r.multiline_window && SINK_RULE_IDS.has(r.id)) {
          // BUG-A 跨行回退：本行是"SQL/敏感拼接锚点"，向后 ≤N 行找 sink（execute/Statement…）
          const w = windowMatch(lines, i, r);
          if (w && !winReported.has(w.sinkIdx)) { winReported.add(w.sinkIdx); via = 'regex:window+' + w.gap + 'line'; }
        }
        if (!via) continue;
        // 命中后分类
        let c = classifyHit(r, rel, suppressSet);
        c = { ...c, via: (c.via ? c.via + ',' : '') + via };
        // test-backed 升级：sink 在 XxxDao.java 且仓库有 XxxDaoTest(含assert) → NO_RED_BASELINE 升 FIXABLE_CANDIDATE
        if (SINK_RULE_IDS.has(r.id) && c.disposition === 'NO_RED_BASELINE') {
          const base = path.basename(rel).split('.')[0];            // e.g. UserDao
          const stripped = base.replace(/(Dao|Repository|Repo|Impl|Service|Controller|Client)$/, ''); // e.g. User
          const hit = testIndex.has(base) || testIndex.has(stripped) || (stripped !== base && testIndex.has(base.replace(/(Impl|Repository|Repo)$/, '')));
          if (hit) c = { ...c, disposition: 'FIXABLE_CANDIDATE', context: 'test-backed', via: 'test-index:' + base };
        }
        // 构造 evidence（secret 指纹化）
        let ev;
        if (/^secret-/.test(r.id)) {
          const sm = line.match(/(?:password|passwd|pwd|secret|token|apikey|api_key|access_key|private_key)\s*[:=]\s*["']([^"']+)["']/i);
          ev = sm ? 'secret=' + fingerprint(sm[1]) : 'secret=<redacted>';
        } else {
          ev = line.trim().length > 160 ? line.trim().slice(0, 160) + '…' : line.trim();
        }
        const f = {
          ruleId: r.id, file: rel, line: i + 1, disposition: c.disposition, context: c.context,
          severity: r.severity, blocking: !!c.blocking, redacted: /^secret-/.test(r.id),
          evidence: ev, via: c.via, warnOnly: !!c.warnOnly, v0_1_behavior: 'builtin-regex 静态判，recall~60%'
        };
        if (cveStale && f.disposition === 'CVE_DEPENDENCY') f.blocking = false;
        findings.push(f);
      }
    }
  }

  // ===== v0.2.17 增强通道：主循环结束后统一补充（不进循环） =====
  const enhanceRes = applyEnhance(repoRoot, tracked, findings, opts);
  // 覆盖率口径跟随开关：增强开 → secrets/sast 从 DEGRADED 升 HEURISTIC（仍不是 OK，诚实）；关 → 保持 DEGRADED
  if (enhanceRes.on && (coverage.secrets === 'DEGRADED' || coverage.sast === 'DEGRADED')) {
    if (process.env.GALAMOTH_NO_ENHANCE !== '1') { coverage.secrets = 'HEURISTIC'; coverage.sast = 'HEURISTIC'; }
  }

  // verdict：有 blocking finding → BLOCK；否则 PASS（但 PARTIAL 因 coverage 有 DEGRADED/NOT_SCANNED）
  const blocking = findings.filter(f => f.blocking);
  const verdict = blocking.length ? 'BLOCK' : (Object.values(coverage).some(v => v === 'NOT_SCANNED') || Object.values(coverage).some(v => v === 'DEGRADED') ? 'PARTIAL' : 'PASS');
  // 报告口径：BLOCK 才 exit1；PARTIAL/PASS 都 exit0（PARTIAL 在首屏藏不住）
  const exitCode = blocking.length ? 1 : 0;

  return {
    verdict, exitCode, coverage, findings, scanRoot: repoRoot,
    stats: { scanned, symlinksSkipped, binariesSkipped, unreadable, tracked: tracked.length, byExt },
    cveStale, snapshotDate,
    counts: countBy(findings)
  };
}

function ruleApplies(r, rel) {
  if (r.file_glob && !matchAny(rel, r.file_glob)) return false;
  if (r.exclude_glob && r.exclude_glob.some(g => minimatch(rel, g))) return false;
  return true;
}
function lineOf(content, needle) { const i = content.indexOf(needle); if (i < 0) return 1; return content.slice(0, i).split(/\n/).length; }

// ---- BUG-A 跨行窗口匹配（数据驱动，W2 多语言可复用）----
// 规则可带：multiline_window(行数N) / window_sql_pattern(锚点行) / window_sink_pattern(sink行)
// 语义：第 i 行命中 sql 锚点，且 i+1..i+N 内某行命中 sink → 判为跨行命中，返回 sink 行号与间距
const _winReCache = {};
function _mkRe(p) {
  if (_winReCache[p]) return _winReCache[p];
  let fl = 'm'; let src = p;
  if (/^\(\?i\)/.test(src)) { fl += 'i'; src = src.replace(/^\(\?i\)/, ''); }
  src = src.replace(/\(\?i\)/g, '');
  try { _winReCache[p] = new RegExp(src, fl); } catch (e) { _winReCache[p] = null; }
  return _winReCache[p];
}
function windowMatch(lines, i, r) {
  const win = r.multiline_window || 0;
  if (win < 1) return null;
  const sqlRe = _mkRe(r.window_sql_pattern || '');
  const sinkRe = _mkRe(r.window_sink_pattern || r.pattern || '');
  if (!sqlRe || !sinkRe) return null;
  if (!sqlRe.test(lines[i])) return null;          // 本行必须是 SQL/敏感锚点
  if (sinkRe.test(lines[i])) return { sinkIdx: i, gap: 0 }; // 同行也算（防御）
  const end = Math.min(lines.length - 1, i + win);
  for (let j = i + 1; j <= end; j++) {
    if (sinkRe.test(lines[j])) return { sinkIdx: j, gap: j - i };
  }
  return null;
}
function makeSkipFinding(rel, why) { return { ruleId: 'scan-skip', file: rel, line: 0, disposition: 'SKIPPED', context: why, severity: 'LOW', blocking: false, redacted: true, evidence: 'symlink 跳过，未跟随', via: 'realpath-fence' }; }
function countBy(fs) { const c = {}; for (const f of fs) c[f.disposition] = (c[f.disposition] || 0) + 1; return c; }

module.exports = { scanRepo, fingerprint, semverLess, parseMavenDeps, parseGradleDeps, parseNpmDeps, parseRequirementsDeps, parseGoModDeps };
