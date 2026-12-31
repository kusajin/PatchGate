'use strict';
/**
 * 增量棘轮内核（W2 §13.8 精化版）
 * ------------------------------------------------------------------
 * 指纹 fp = ruleId + 文件相对路径 + 归一化证据（去行号 / 去变量名 / 去字面量）
 *   —— 行号会漂移、变量名会改，但"结构"稳定，所以归一化后同结构命中同一 fp。
 * 基线条目 = { fp: count }  —— 记录"这个结构在基线里出现过几次"（不是 Set 去重！）
 * 判定：
 *   无基线文件        → 全部 bucket=new（老仓库第一次 scan 前不建基线时的安全默认）
 *   有基线：该 fp 的第 index 次出现
 *        index <= baseCount → legacy（老债，不阻断）
 *        index >  baseCount → new    （多出来的是新债，阻断）
 * Shrink（只紧不松）：
 *   重新 write 基线时用"当前真实 count"覆盖 → 修掉的老债 count 自动下调 / 归零删除；
 *   于是"同文件写回一个同结构漏洞"会因为 curCount 超过 baseCount 被判 new，无法白嫖。
 * 出现序号 index 是第 4 道保险：同文件 3 处结构相同 = fp#1/#2/#3，第 4 处 fp#4 > baseCount(3) → new。
 */
const fs = require('fs');
const path = require('path');

const BASELINE_FILE = path.join('.galamoth', 'baseline.json');
const BASELINE_VERSION = 1;

/**
 * 归一化证据：抽掉会漂移的东西（行号/数字/变量名/字面量），只留"结构"。
 * v2（v0.2.14 修误报）：字符串字面量不再整段抹成 "S"——而是**保留其中的 SQL 结构**
 *   （动词 + FROM/JOIN/UPDATE/INTO/TABLE 后紧跟的表名）。否则
 *   `execute("select * from users…"+a)` 与 `execute("delete from logs…"+b)`
 *   会被抹成同一个 `ID.execute("ID"+ID)` → 同指纹 → 谁排在文件前面谁就占用
 *   legacy 名额被放行（顶部插入的新漏洞会被静默放过，见场景B实测）。保留表名后
 *   两者指纹不同 → 新结构 baseCount=0 → 无论插在文件哪都判 NEW。
 * 权衡（诚实）：重命名表 = 新指纹 = 全部转 new（更吵但更安全，不静默漏放）。
 */
const SQL_STRUCTURE_KW = /^(select|insert|update|delete|from|join|into|table|create|drop|alter|truncate|replace|merge)$/i;
const SQL_OTHER_KW = /^(where|set|values|and|or|on|order|by|group|having|limit|distinct|union|all|exec|execute|executequery|executeupdate|preparestatement)$/i;
function _tables(body){const out=[];const re=/\b(from|join|into|table|update)\s+([A-Za-z_$][\w$]*)/gi;let m;while((m=re.exec(body)))out.push(m[2]);return out;}
// v0.2.26 修复（回归自 705392e「表名数字塌陷」）：_strKeep 之前只留表名、丢了动词，
// 导致 `select from users` 与 `delete from users` 同表不同动词 → 指纹碰撞 →
// 顶部插入的 delete 会占用老 select 的 legacy 名额被静默放行（T-FPB-5 / E2E 场景B）。
// 现在把「首个 SQL 动词」也并入指纹：动词+表名一起决定结构，同表不同动词不再碰撞。
const SQL_VERB_RE = /\b(select|insert|update|delete|create|drop|alter|truncate|replace|merge|call|exec|execute|executequery|executeupdate|preparestatement)\b/i;
function _verbOf(body){const m=SQL_VERB_RE.exec(body);return m?m[1].toLowerCase():'';}
function _strKeep(body){
  const v=_verbOf(body); const t=_tables(body);
  const parts=[]; if(v)parts.push(v);
  for(const x of t)parts.push(Buffer.from(x.toLowerCase()).toString('hex'));
  return parts.length?parts.join(':'):'NONE';
}
function _normCode(s){return s.replace(/\b0x[0-9a-fA-F]+\b/g,'HEX').replace(/\b\d[\d_]*\b/g,'N');}
// 单遍扫描：按「成对的同类引号」切出字符串字面量（允许内部含另一种引号），
// 字面量内容替换为 _strKeep(保留 SQL 动词+表名)，其余代码做数字/十六进制归一。
// 单/双引号必须同步提取与替换：否则 `... WHERE x='" + n + "'` 这类 Java 拼接会因
// 引号错位把 SQL 结构抹成 NONE，使不同表/不同动词命中同一指纹（v0.2.26 回归）。
function normalizeEvidence(ev){
  const raw=String(ev==null?'':ev);
  const LIT=/('((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g;
  let out='',last=0,m;
  while((m=LIT.exec(raw))){
    const q=m[1][0],body=m[2]!=null?m[2]:m[3];
    out+=_normCode(raw.slice(last,m.index))+q+_strKeep(body)+q;
    last=LIT.lastIndex;
  }
  out+=_normCode(raw.slice(last));
  return out
    .replace(/\b[A-Za-z_$][\w$]*\b/g,w=>(SQL_STRUCTURE_KW.test(w)||SQL_OTHER_KW.test(w))?w.toLowerCase():'ID')
    .replace(/\s*([.()])\s*/g,'$1').replace(/\s+/g,' ').trim();
}
/** 一条 finding 的稳定指纹（不含行号 → 行号漂移不影响）。 */
function fingerprintOf(f) {
  return (f.ruleId || '?') + '|' + (f.file || '?') + '|' + normalizeEvidence(f.evidence);
}

function baselinePath(repoRoot) { return path.join(repoRoot, BASELINE_FILE); }

/** 读基线；不存在返回 null（= 无基线模式，全部 new）。 */
function loadBaseline(repoRoot) {
  try {
    const p = baselinePath(repoRoot);
    if (!fs.existsSync(p)) return null;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!j || typeof j !== 'object' || !j.entries) return null;
    // entries: { fp: {count, first_seen, examples:[line]} }
    return { version: j.version || BASELINE_VERSION, base_ref: j.base_ref || null, created_at: j.created_at || null, expires_at: j.expires_at || null, entries: j.entries };
  } catch (e) { return null; }
}

/**
 * 用"当前这批 findings"生成一份基线内容（write 用）。
 * 天然 shrink：count 就是此刻真实出现次数，修掉的不会写进来。
 */
function computeBaselineEntries(findings, date) {
  const now = date || new Date().toISOString();
  const m = {};
  for (const f of findings) {
    if (f.ruleId === 'scan-skip' || f.disposition === 'SKIPPED') continue;
    const fp = fingerprintOf(f);
    if (!m[fp]) m[fp] = { count: 0, since: now, ruleId: f.ruleId, file: f.file, example_evidence: String(f.evidence || '').slice(0, 120) };
    m[fp].count++;
  }
  return m;
}

function writeBaseline(repoRoot, findings, opts) {
  opts = opts || {};
  const dir = path.join(repoRoot, '.galamoth');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const entries = computeBaselineEntries(findings);
  // ★衔接点③★ 到期锚点复用：若已有一份**未过期**基线且调用方未显式 --reset-expiry，
  // 沿用其 created_at/expires_at。expires_at 是“90 天复审锚点”，不该每次 --write 刷新。
  // 否则 PR 分支修完老债后重跑 write，expires_at 比 main 上早几天建的基线晚 →
  // integrityCheck 误报“到期时间延后” → exit 30 假阳性（内容其实是纯 Shrink）。
  let created_at = new Date().toISOString();
  let expires_at = opts.expiresAt || new Date(Date.now() + 90 * 864e5).toISOString();
  let reusedExpiry = false;
  if (!opts.resetExpiry && !opts.expiresAt) {
    const prev = loadBaseline(repoRoot);
    if (prev && prev.expires_at) {
      const pe = new Date(prev.expires_at).getTime();
      if (!Number.isNaN(pe) && pe > Date.now()) { created_at = prev.created_at || created_at; expires_at = prev.expires_at; reusedExpiry = true; }
    }
  }
  const doc = {
    version: BASELINE_VERSION,
    tool: 'galamoth',
    phase: 'ratchet-baseline',
    created_at,
    base_ref: opts.baseRef || null,
    expires_at,
    expires_at_reused: reusedExpiry,
    total_fingerprints: Object.keys(entries).length,
    total_occurrences: Object.values(entries).reduce((a, e) => a + e.count, 0),
    entries
  };
  fs.writeFileSync(baselinePath(repoRoot), JSON.stringify(doc, null, 2) + '\n');
  return doc;
}

/**
 * 给 findings 挂 ratchet 标注（纯函数，不改入参）。
 * 返回新数组，每条多一个 f.ratchet = {fp,index,baseCount,curCount,bucket}。
 * @param {Array} findings
 * @param {object|null} baseline loadBaseline() 的结果；null=无基线模式
 */
function annotateRatchet(findings, baseline) {
  const valid = findings.filter(f => f.ruleId !== 'scan-skip' && f.disposition !== 'SKIPPED');
  // 按 fp 分组，组内按行号升序 → 决定出现序号 index
  const byFp = {};
  for (const f of valid) { const fp = fingerprintOf(f); (byFp[fp] = byFp[fp] || []).push(f); }
  const indexOf = new Map(); // finding -> index
  for (const k of Object.keys(byFp)) {
    byFp[k].sort((a, b) => (a.line || 0) - (b.line || 0));
    byFp[k].forEach((f, i) => indexOf.set(f, i + 1));
  }
  return findings.map(f => {
    const g = { ...f };
    if (f.ruleId === 'scan-skip' || f.disposition === 'SKIPPED') { g.ratchet = null; return g; }
    const fp = fingerprintOf(f);
    const index = indexOf.get(f) || 1;
    const curCount = (byFp[fp] || []).length;
    let baseCount = 0;
    if (baseline && baseline.entries && baseline.entries[fp]) baseCount = baseline.entries[fp].count || 0;
    let bucket;
    if (!baseline) bucket = 'new';               // 无基线：全当新债（安全默认）
    else bucket = (index <= baseCount) ? 'legacy' : 'new';
    // 棘轮对 blocking 的影响：legacy 降为非阻断；new 保持原 blocking
    g.ratchet = { fp, index, baseCount, curCount, bucket };
    if (bucket === 'legacy') { g.blocking = false; g.ratchetBucket = 'legacy'; }
    else { g.ratchetBucket = 'new'; }
    return g;
  });
}

/** 统计分桶结果，给报告/退出码用。 */
function ratchetSummary(annotated) {
  let legacy = 0, fresh = 0, freshBlocking = 0;
  for (const f of annotated) {
    if (!f.ratchet) continue;
    if (f.ratchet.bucket === 'legacy') legacy++;
    else { fresh++; if (f.blocking) freshBlocking++; }
  }
  return { legacy, fresh, freshBlocking };
}

/**
 * ★接通★ 棘轮分桶 × 人工处置台账（W2 §13.8 × §12 连接点）
 * ann0 = annotateRatchet(findings, baseline) 的输出（已挂 .ratchet 并按 legacy 降级）
 * 再叠加 decisions.json：
 *   - ignore/accept_risk/false_positive 且未过期 → 解除阻断（clearedBy）
 *   - ignore 已过期 / send_to_ai / manual_fix / rotate / upgrade → 不解除，保留桶判定
 * 无决定 → 使用 ann0 的桶结果（legacy 不阻断 / new 保留原 blocking）
 */
function mergeDecisionsIntoRatchet(ann0, decStore) {
  const dispose = require('./dispose');
  const valid = ann0.filter(f => f.ratchet);
  const map = dispose.buildKeyMap(valid);           // finding副本 -> key
  // 兼容：原对象 key 也建一份（调用方可能拿原对象查）
  const out = ann0.map(g => {
    if (!g.ratchet) return g;
    const h = { ...g };
    const key = map.get(g);
    const e = key ? dispose.findDecisionFor(decStore, key, g) : dispose.findDecisionFor(decStore, g.ruleId + '@' + g.file, g);
    if (!e) return h;
    const clearing = (e.decision === 'ignore' || e.decision === 'accept_risk' || e.decision === 'false_positive') && !(e.decision === 'ignore' && dispose.isExpired(e));
    h.userDecision = { key: e.key || key, decision: e.decision, by: e.actor || e.by, at: e.at, reason: e.reason, expires_at: e.expires_at };
    if (clearing) { h.blocking = false; h.clearedBy = e.decision; h.ratchetBucket = g.ratchet.bucket + ':cleared'; }
    else h.userDecisionPending = true; // 已表态但还没修好
    return h;
  });
  return out;
}

function ratchetBucketSummary(findings) {
  const s = { legacy: 0, legacyCleared: 0, fresh: 0, freshCleared: 0, newBlocking: 0 };
  for (const f of findings) {
    const b = f.ratchetBucket || (f.ratchet ? f.ratchet.bucket : null); if (!b) continue;
    if (b === 'legacy') s.legacy++; else if (b === 'legacy:cleared') s.legacyCleared++;
    else if (b === 'new:cleared') s.freshCleared++; else if (b === 'new') { s.fresh++; if (f.blocking) s.newBlocking++; }
  }
  return s;
}


function baselineExpired(bl) { return !!(bl && bl.expires_at && new Date(bl.expires_at) <= new Date()); }

function integrityCheck(repoRoot, baseRef, decStore) {
  const { execSync } = require('child_process'); const fsx = require('fs'); const pm = require('path');
  const cur = loadBaseline(repoRoot);
  if (!cur) return { ok: true, skipped: 'no-current-baseline', violations: [] };
  let baseText = null;
  for (const r of (baseRef ? [baseRef] : ['origin/main','origin/master','main','master','HEAD~1'])) {
    try { baseText = execSync('git show ' + r + ':.galamoth/baseline.json', { cwd: repoRoot, stdio: ['ignore','pipe','ignore'], encoding: 'utf8', maxBuffer: 1 << 24 }); break; } catch (e) {}
  }
  if (baseText == null) return { ok: true, skipped: 'no-base-ref', violations: [] };
  let base; try { base = JSON.parse(baseText); } catch (e) { return { ok: true, skipped: 'base-unparsable', violations: [] }; }
  const violations = [];
  for (const fp of Object.keys(cur.entries || {})) {
    const c = (cur.entries[fp] && cur.entries[fp].count) || 0;
    const b = base.entries && base.entries[fp] ? (base.entries[fp].count || 0) : 0;
    if (!base.entries || !base.entries[fp]) violations.push('新增指纹 ' + fp.slice(0, 16) + '…(count=' + c + ')');
    else if (c > b) violations.push('次数增加 ' + fp.slice(0, 16) + '… ' + b + '→' + c);
  }
  if (base.expires_at && cur.expires_at && Math.abs(new Date(cur.expires_at)-new Date(base.expires_at))>60000) violations.push('到期时间延后 ' + base.expires_at.slice(0,19) + '→' + cur.expires_at.slice(0,19) + '（忽略<60s时钟噪声）');
  if (!violations.length) return { ok: true, found: true, violations: [] };
  const dispose = require('./dispose'); const dec = decStore || dispose.loadDecisions(repoRoot);
  let owners = []; try { owners = fsx.readFileSync(pm.join(repoRoot, '.galamoth', 'CODEOWNERS'), 'utf8').split(/\r?\n/).map(x => x.trim()).filter(Boolean); } catch (e) {}
  const approved = (dec.entries || []).filter(e => e.decision === 'baseline_approve' && owners.indexOf(e.actor) >= 0).map(e => e.actor);
  if (approved.length) return { ok: true, found: true, violations, approvedBy: approved };
  return { ok: false, found: true, violations, approvedBy: [] };
}


/**
 * 衔接点③：prune / check 衔接。
 * 纯 integrityCheck 的口径不变（新增指纹 / 次数增加 / 到期延后 → 违规 → exit 30）。
 * 但 PR 中「顺手修掉老债并执行 galamoth baseline --prune」是合法收紧：
 * 若 current 相比 base 没有任何「新增/变多/延后」，只是变少（Shrink），或变少但伴随 baseline_prune 决定 → ok。
 * --check 走本函数：Shrink 一律放行（基线变小不需要审批）；有变多/新增才需 baseline_prune|baseline_approve 审批。
 */
function checkWithPrune(repoRoot, baseRef, decStore) {
  const ic = integrityCheck(repoRoot, baseRef, decStore);
  if (ic.skipped || ic.ok) return ic;
  const { execSync } = require('child_process');
  let baseText = null; for (const r of (baseRef ? [baseRef] : ['origin/main','origin/master','main','master','HEAD~1'])) { try { baseText = execSync('git show ' + r + ':.galamoth/baseline.json', { cwd: repoRoot, stdio: ['ignore','pipe','ignore'], encoding: 'utf8', maxBuffer: 1<<24 }); break; } catch (e) {} }
  let base = null; try { base = JSON.parse(baseText); } catch (e) {} const cur = loadBaseline(repoRoot); if (!base || !cur) return ic;
  let added = 0, grown = 0, shrunk = 0;
  for (const fp of Object.keys(base.entries || {})) { const a = base.entries[fp].count || 0, c = (cur.entries[fp] && cur.entries[fp].count) || 0; if (c < a) shrunk++; if (c > a) grown++; }
  for (const fp of Object.keys(cur.entries || {})) if (!base.entries[fp]) added++;
  const expiryLater = base.expires_at && cur.expires_at && (new Date(cur.expires_at) - new Date(base.expires_at) > 60000);
  const contentGrow = ic.violations.filter(v => /^(新增指纹|次数增加)/.test(v));
  const dispose = require('./dispose'); const dec = decStore || dispose.loadDecisions(repoRoot);
  let owners = []; try { owners = require('fs').readFileSync(require('path').join(repoRoot, '.galamoth', 'CODEOWNERS'), 'utf8').split(/\r?\n/).map(x => x.trim()).filter(Boolean); } catch (e) {}
  const approveOk = (dec.entries || []).some(e => e.decision === 'baseline_approve' && (!owners.length || owners.indexOf(e.actor) >= 0));
  const pruneOk = (dec.entries || []).some(e => (e.decision === 'baseline_prune' || e.decision === 'baseline_approve') && (!owners.length || owners.indexOf(e.actor) >= 0));
  const baseExpired = !!base.expires_at && new Date(base.expires_at).getTime() <= Date.now() + 60000;
  // 纯 Shrink（无新增/无变多）= PR 顺手修掉老债 → 合法收紧放行
  if (added === 0 && grown === 0 && contentGrow.length === 0) {
    if (!expiryLater) return { ok: true, found: true, shrunk, approvedBy: !ic.ok ? 'shrink' : undefined, note: '基线只变小（Shrink ' + shrunk + ' 条），合法收紧，放行' };
    if (baseExpired || approveOk) return { ok: true, found: true, shrunk, approvedBy: approveOk ? 'baseline_approve' : 'expired-baseline-refresh', note: '纯 Shrink ' + shrunk + '；到期锚点' + (baseExpired ? '旧基线已过期，合法复审' : 'CODEOWNERS 审批') };
    return { ok: false, found: true, violations: ['到期时间延后 ' + String(base.expires_at).slice(0,19) + '→' + String(cur.expires_at).slice(0,19) + '（内容纯 Shrink，但旧锚点未过期 → 需 CODEOWNERS baseline_approve）'] };
  }
  if (contentGrow.length === 0) { // 只有到期漂移 + 内容有新增/变多？不会到这
    return approveOk || baseExpired ? { ok: true, found: true, shrunk } : { ok: false, found: true, violations: ic.violations };
  }
  if (pruneOk && (!expiryLater || approveOk || baseExpired)) return { ok: true, found: true, shrunk, approvedBy: 'decision', note: '有 baseline_prune/approve 决定，新增/变多放行' };
  return { ok: false, found: true, violations: ic.violations };
}

module.exports = { checkWithPrune, normalizeEvidence, fingerprintOf, loadBaseline, writeBaseline, computeBaselineEntries, annotateRatchet, ratchetSummary, mergeDecisionsIntoRatchet, ratchetBucketSummary, baselineExpired, integrityCheck, BASELINE_FILE };
