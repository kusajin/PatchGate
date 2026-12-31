'use strict';
/**
 * 处置环节（W2 §12）：scan 出 findings 之后，让人对每条/每类问题做决定并**留痕**。
 * 设计（跟 consent 同一套交互/非交互分支）：
 *   - 交互 TTY：默认**按归宿整类批量**问，可下钻单条；随时退出，实时落盘 decisions.json；重进只列 pending。
 *   - 非交互（CI/--json/--quiet/无TTY/环境变量 CI）：绝不弹问（会挂死）。只读已有 decisions；
 *     没决定的 blocking finding → 保持阻断（exit 1），由调用方用 --class/--id 显式写决定。
 * 身份：key = ruleId@file#序号（同 ruleId@file 多条时用出现序号区分，呼应棘轮 count 思路，避免碰撞误放）。
 * 哪些决定能"解除阻断"：只有 ignore(未过期) / false_positive / accept_risk 三种。
 *   send_to_ai / manual_fix / rotate / upgrade 仍保留阻断，只是被打上决策标记，供 apply/报告使用。
 * 高危（LEAK / CVE_DEPENDENCY）选 ignore/accept_risk/false_positive 必须 --reason；ignore 还必须 --ttl。
 */
const fs = require('fs');
const path = require('path');

const DECISION_VERSION = 1;

// 每类归宿允许的处置动作
const OPTIONS_FOR = {
  LEAK:            ['rotate', 'manual_fix', 'ignore', 'false_positive'],
  CVE_DEPENDENCY:  ['upgrade', 'manual_fix', 'accept_risk', 'ignore', 'false_positive'],
  FIXABLE_CANDIDATE: ['send_to_ai', 'manual_fix', 'ignore', 'false_positive'],
  NO_RED_BASELINE: ['send_to_ai', 'manual_fix', 'accept_risk', 'ignore', 'false_positive'],
  FLAKY_BASELINE:  ['manual_fix', 'accept_risk', 'ignore', 'false_positive'],
  STYLE:           ['manual_fix', 'accept_risk', 'ignore', 'false_positive'],
  SUPPRESSED:      [] // 已豁免，不参与处置
};
// 需要强制理由的动作所在的高危归宿
const HIGH_RISK = new Set(['LEAK', 'CVE_DEPENDENCY']);
// 能解除阻断的决定
const CLEARING = new Set(['ignore', 'false_positive', 'accept_risk']);
// 人可读说明
const DECISION_LABEL = {
  send_to_ai: '送 AI 自动修（fix --apply）', manual_fix: '我手动修', rotate: '轮换密钥（人去做，工具只记录）',
  upgrade: '升级依赖（人去做）', accept_risk: '接受风险（填理由）', ignore: '暂时忽略（需理由+过期）', false_positive: '误报（标记，不上报）'
};

function decisionsPath(repoRoot) { return path.join(repoRoot, '.galamoth', 'decisions.json'); }

function loadDecisions(repoRoot) {
  const p = decisionsPath(repoRoot);
  const empty = { version: DECISION_VERSION, entries: [] };
  if (!fs.existsSync(p)) return empty;
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!j || !Array.isArray(j.entries)) return empty;
    return { version: j.version || DECISION_VERSION, entries: j.entries };
  } catch (e) { return empty; }
}

// 构造 key；同 ruleId@file 多条时加 #序号
function buildKeyMap(findings) {
  const seen = {}; const map = new Map(); // finding -> key
  const order = {};
  for (const f of findings) {
    if (f.ruleId === 'scan-skip' || f.disposition === 'SKIPPED') { map.set(f, null); continue; }
    const base = f.ruleId + '@' + f.file;
    const n = (order[base] = (order[base] || 0) + 1);
    // 单条时（只有1个）不加序号，保持向后兼容 ruleId@file；多条才 #n
    const total = findings.filter(x => x.ruleId === f.ruleId && x.file === f.file).length;
    const key = total > 1 ? base + '#' + n : base;
    map.set(f, key);
  }
  return map;
}

// 找某 finding 的有效决定（key 精确匹配；兼容旧的无序号 ruleId@file）
function findDecisionFor(dec, key, f) {
  if (!dec || !dec.entries) return null;
  let hit = dec.entries.find(e => e.key === key);
  if (!hit && key && key.includes('#')) { const base = key.replace(/#\d+$/, ''); hit = dec.entries.find(e => e.key === base); }
  if (!hit && f) hit = dec.entries.find(e => e.ruleId === f.ruleId && e.file === f.file && (e.line === f.line || !e.line));
  return hit || null;
}

function isExpired(entry) { return !!(entry.expires_at && new Date(entry.expires_at) <= new Date()); }

/**
 * 把 decisions 应用到 findings：给每条挂 f.userDecision（决定对象或 null），
 * 并对 CLEARING 且未过期的决定把 f.blocking 置 false、f.clearedBy 标记来源。
 * 返回 { findings, changed:[key] }。纯函数，不改入参。
 */
function applyDecisions(findings, dec) {
  const keyMap = buildKeyMap(findings);
  const out = findings.map(f => {
    const g = { ...f };
    const key = keyMap.get(f);
    const e = key ? findDecisionFor(dec, key, f) : null;
    if (!e) { g.userDecision = null; return g; }
    g.userDecision = { decision: e.decision, reason: e.reason, by: e.by, at: e.at, expires_at: e.expires_at, result: e.result || null, key: e.key || key };
    if (CLEARING.has(e.decision) && !(e.decision === 'ignore' && isExpired(e))) {
      g.blocking = false; g.clearedBy = e.decision;
    }
    return g;
  });
  return out;
}

/** 校验一个决定是否合法（归宿允许？高危是否带理由？ignore 是否带 ttl？） */
function validateDecision(disposition, action, opts) {
  opts = opts || {};
  const allowed = OPTIONS_FOR[disposition] || [];
  if (!allowed.length) return { ok: false, err: disposition + ' 不参与处置（已豁免或无动作）' };
  if (!allowed.includes(action)) return { ok: false, err: action + ' 不适用于 ' + disposition + '；可选：' + allowed.join('/') };
  if (HIGH_RISK.has(disposition) && (action === 'ignore' || action === 'accept_risk' || action === 'false_positive')) {
    if (!opts.reason || String(opts.reason).trim().length < 4) return { ok: false, err: '高危项（' + disposition + '）选 ' + action + ' 必须 --reason（≥4字）' };
  }
  if (action === 'ignore') {
    if (!opts.ttl && !opts.expires_at) return { ok: false, err: 'ignore 必须 --ttl <天数>（豁免会过期，不能永久）' };
  }
  return { ok: true };
}

/** 追加一条决定到 decisions.json（原子写：读-改-写）。返回写入的 entry。 */
function recordDecision(repoRoot, entry) {
  const dir = path.join(repoRoot, '.galamoth'); fs.mkdirSync(dir, { recursive: true });
  const dec = loadDecisions(repoRoot);
  const now = new Date().toISOString();
  let expires_at = entry.expires_at || null;
  if (entry.decision === 'ignore' && !expires_at && entry.ttl) expires_at = new Date(Date.now() + parseInt(entry.ttl, 10) * 86400000).toISOString();
  const rec = {
    key: entry.key, ruleId: entry.ruleId, file: entry.file, line: entry.line || 0,
    disposition: entry.disposition, decision: entry.decision,
    actor: entry.actor || process.env.USER || process.env.USERNAME || 'unknown',
    at: entry.at || now, reason: entry.reason || '', ttlDays: entry.ttl ? parseInt(entry.ttl, 10) : null,
    expires_at, result: entry.result || null
  };
  // 同 key 覆盖（后决定为准）
  const i = dec.entries.findIndex(e => e.key === rec.key);
  if (i >= 0) dec.entries[i] = rec; else dec.entries.push(rec);
  fs.writeFileSync(decisionsPath(repoRoot), JSON.stringify(dec, null, 2) + '\n');
  return rec;
}

/** 按归宿分组 findings（用于批量处置） */
function groupByClass(findings) {
  const g = {};
  for (const f of findings) { if (f.ruleId === 'scan-skip' || f.disposition === 'SKIPPED') continue; (g[f.disposition] = g[f.disposition] || []).push(f); }
  return g;
}

/**
 * 交互式处置循环。io = { prompt(q)=>Promise<string>, out(s)=>void }。
 * 默认按类批量；输入 "1"..n 选某类整批设同一决定；输入 "d <行号>" 下钻单条；"q" 保存退出。
 * 每设一决定立即 recordDecision（实时落盘，断点续做）。
 */
async function runDisposeInteractive(repoRoot, findings, io) {
  const keyMap = buildKeyMap(findings);
  const dec = loadDecisions(repoRoot);
  const out = io.out || (s => process.stdout.write(s + '\n'));
  const groups = groupByClass(findings);
  const classes = Object.keys(groups).filter(k => OPTIONS_FOR[k] && OPTIONS_FOR[k].length);
  let acted = 0;
  // BUG-FIX: 自管行队列——不用 readline（管道输入下 question 会 ERR_USE_AFTER_CLOSE / 挂死）。
  // 一次性监听 stdin，按 \n 切行，问一次取一行；EOF 返回 'q'（退出并保留已写决定）。
  // 关键：管道 stdin 初始是 paused，必须显式 resume()，否则 data 永不触发、ask 永远挂起——
  // 这正是此前「交互菜单只能在真 TTY、端到端从没跑通」的根因。
  let _buf = ''; let _eof = false; const _waiters = [];
  if (!io.prompt && process.stdin && typeof process.stdin.on === 'function') {
    try { process.stdin.setEncoding('utf8'); } catch (e) {}
    process.stdin.on('data', c => { _buf += c; let i; while ((i = _buf.indexOf('\n')) >= 0) { const l = _buf.slice(0, i); _buf = _buf.slice(i + 1); if (_waiters.length) _waiters.shift()(l); } });
    process.stdin.on('end', () => { _eof = true; if (_buf.length && _waiters.length) { const l = _buf; _buf = ''; _waiters.shift()(l); } while (_waiters.length) _waiters.shift()('q'); });
    try { process.stdin.resume(); } catch (e) {}
  }
  const ask = async (q) => {
    if (io.prompt) return io.prompt(q);
    process.stdout.write(q);
    if (_eof) return 'q';
    return new Promise(r => _waiters.push(r));
  };
  for (;;) {
    // 实时重算每类 pending 数
    const cur = loadDecisions(repoRoot);
    out('\n========== galamoth dispose — ' + path.basename(repoRoot) + ' ==========');
    const rows = [];
    let idx = 0; const classIdx = [];
    for (const c of classes) {
      const items = groups[c].map(f => ({ f, key: keyMap.get(f) }));
      const pending = items.filter(x => { const e = findDecisionFor(cur, x.key, x.f); return !e || (e.decision === 'ignore' && isExpired(e)); });
      if (!items.length) continue;
      idx++; classIdx.push({ c, items, pending });
      const doneN = items.length - pending.length;
      rows.push('  [' + idx + '] ' + c + '  ' + items.length + ' 条（已决定 ' + doneN + ' / 待定 ' + pending.length + '）  可选: ' + OPTIONS_FOR[c].join(','));
    }
    if (!rows.length) { out('全部处置完成。'); break; }
    out(rows.join('\n'));
    out('  操作: 「<编号> <动作> [理由] [ttl天]」整类批量 | 「<编号> s」进该类明细（再输 d <行> <动作> [理由] [ttl]）| 「q」退出（已写的已落盘）');
    const line = String(await ask('dispose> ')).trim();
    if (!line || line === 'q' || line === 'quit' || line === 'exit') break;
    const m = line.match(/^(\d+)\s+(\S+)(?:\s+(.+?))?(?:\s+(\d+))?$/);
    if (!m) { out('  无法解析，格式：<编号> <动作> [理由] [ttl天]'); continue; }
    const ci = parseInt(m[1], 10) - 1; if (ci < 0 || ci >= classIdx.length) { out('  编号越界'); continue; }
    const { c, items } = classIdx[ci]; const action = m[2]; const reason = m[3] || ''; const ttl = m[4] || '';
    if (/^s$/.test(action)) { // 下钻：导航命令，先于 validate 放行
      out('  —— ' + c + ' 明细（输入 d <行号> 处置单条）——');
      items.forEach((x, k) => { const e = findDecisionFor(cur, x.key, x.f); out('   ' + (k + 1) + '. ' + x.f.ruleId + '@' + x.f.file + ':' + x.f.line + '  ' + (x.f.evidence || '').slice(0, 60) + (e ? '  [已=' + e.decision + ']' : '')); });
      const dl = String(await ask('  单条> ')).trim().match(/^d\s+(\d+)\s+(\S+)(?:\s+(.+?))?(?:\s+(\d+))?$/);
      if (!dl) { out('  取消'); continue; }
      const it = items[parseInt(dl[1], 10) - 1]; if (!it) { out('  越界'); continue; }
      const v2 = validateDecision(c, dl[2], { reason: dl[3] || '', ttl: dl[4] || '' }); if (!v2.ok) { out('  ✘ ' + v2.err); continue; }
      recordDecision(repoRoot, { key: it.key, ruleId: it.f.ruleId, file: it.f.file, line: it.f.line, disposition: c, decision: dl[2], reason: dl[3] || '', ttl: dl[4] || '' });
      out('  ✔ 单条已记 ' + it.f.ruleId + '@' + it.f.file + ' → ' + dl[2]); acted++; continue;
    }
    const v = validateDecision(c, action, { reason, ttl }); if (!v.ok) { out('  ✘ ' + v.err); continue; }
    // 整类批量
    let n = 0;
    for (const x of items) { const e = findDecisionFor(cur, x.key, x.f); if (e && !(e.decision === 'ignore' && isExpired(e))) continue; recordDecision(repoRoot, { key: x.key, ruleId: x.f.ruleId, file: x.f.file, line: x.f.line, disposition: c, decision: action, reason, ttl }); n++; }
    out('  ✔ ' + c + ' 批量记 ' + n + ' 条 → ' + action + (DECISION_LABEL[action] ? '（' + DECISION_LABEL[action] + '）' : '')); acted += n;
  }
  return { acted, decisions: loadDecisions(repoRoot) };
}

module.exports = {
  DECISION_VERSION, OPTIONS_FOR, HIGH_RISK, CLEARING, DECISION_LABEL,
  decisionsPath, loadDecisions, buildKeyMap, findDecisionFor, isExpired,
  applyDecisions, validateDecision, recordDecision, groupByClass, runDisposeInteractive
};
