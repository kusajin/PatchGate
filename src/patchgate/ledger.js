'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 追加式 JSONL 运行台账 + 哈希链 + 可选 HMAC-SHA256 / Ed25519 签名。
// 密钥只从环境变量/Api 参数读取，绝不写入 policy、报告或台账。
const BODY_FIELDS = [
  'seq', 'run_id', 'finished_at', 'repo', 'verdict', 'reason_code', 'reason',
  'operator', 'models', 'policy_sha256', 'pack', 'base_commit', 'patch_sha256',
  'targets', 'tests', 'rollback', 'prev_sha256', 'checks', 'loop_id', 'round',
  // 多日 MR 观测维度（可选字段）：旧台账缺少这些键时 hashBody 跳过，哈希链向后兼容
  'mr_id', 'mode', 'changed_files', 'suppressed_count', 'advisory', 'test_selection_mode',
  // 记录类型与人工评审（可选字段）：type 缺省视为 'run'；人审记录为 'human_review'
  'type', 'ref_seq', 'reviewed_at', 'decision', 'reviewer',
];
const SIG_ALG = 'hmac-sha256';
const SIG_ALG_ED25519 = 'ed25519';

function hashBody(rec) {
  const body = {};
  // 仅纳入实际存在的字段：历史记录没有新增观测键时，计算结果与旧版完全一致
  for (const k of BODY_FIELDS) if (rec[k] !== undefined) body[k] = rec[k];
  return crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

function signHash(hash, key) {
  return crypto.createHmac('sha256', String(key)).update(String(hash)).digest('hex');
}

// Ed25519 非对称签名：便于跨组织/多方凭公钥验签，无需共享对称密钥。
function signEd25519(hash, privateKey) {
  return crypto.sign(null, Buffer.from(String(hash), 'utf8'), privateKey).toString('hex');
}

function verifyEd25519(hash, publicKey, sig) {
  try {
    return crypto.verify(null, Buffer.from(String(hash), 'utf8'), publicKey, Buffer.from(String(sig), 'hex'));
  } catch (e) { return false; }
}

// 接受 PEM 内容或 PEM 文件路径；不把内联私钥当普通字符串，避免误用。
function resolveKeyMaterial(val, label) {
  if (!val) return null;
  const s = String(val).trim();
  if (s.startsWith('-----BEGIN')) return s;
  if (fs.existsSync(s) && fs.statSync(s).isFile()) return fs.readFileSync(s, 'utf8');
  throw new Error(label + ' 必须是 PEM 内容或存在的 PEM 文件路径');
}

function generateKeypair() {
  const kp = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return Object.assign(kp, { fingerprint: keyFingerprint(kp.publicKey) });
}

function keyFingerprint(publicKey) {
  const der = crypto.createPublicKey(resolveKeyMaterial(publicKey, '公钥')).export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

function readLedger(filePath) {
  const p = path.resolve(filePath);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).map(line => {
    try { return JSON.parse(line); } catch (e) { return { _corrupt: line }; }
  });
}

// 跨进程文件锁：seq 与 prev_sha256 依赖最后一条记录，读→算→写必须在临界区内串行，
// 否则并行 CI/loop 写同一台账会产生重复 seq 与哈希链断裂。锁超时即 fail-closed。
function withFileLock(filePath, fn, opts = {}) {
  const lockPath = filePath + '.lock';
  const timeoutMs = opts.lockTimeoutMs == null ? 10000 : Math.max(0, Number(opts.lockTimeoutMs));
  const staleMs = opts.lockStaleMs == null ? 30000 : Math.max(1000, Number(opts.lockStaleMs));
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const started = Date.now();
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, String(process.pid) + '\n');
      break;
    } catch (e) {
      // EEXIST=被占用；Windows 上锁文件处于 delete-pending 时与持有者 unlink 竞争可能抛 EPERM/EACCES/ENOENT，一并按竞争重试
      if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EACCES' && e.code !== 'ENOENT') throw e;
      // 仅当持锁进程已死亡且锁超过 staleMs 时清理，避免误删活跃进程的锁
      try {
        const st = fs.statSync(lockPath);
        const owner = Number(String(fs.readFileSync(lockPath, 'utf8')).trim());
        let dead = false;
        if (owner > 0) {
          try { process.kill(owner, 0); } catch (ke) { dead = ke.code === 'ESRCH'; }
        }
        if (dead && Date.now() - st.mtimeMs > staleMs) fs.unlinkSync(lockPath);
      } catch (_) { /* ignore */ }
      if (Date.now() - started >= timeoutMs) throw new Error('台账锁获取超时: ' + lockPath);
      Atomics.wait(wait, 0, 0, 8);
    }
  }
  try { return fn(); }
  finally {
    try { fs.closeSync(fd); } catch (_) {}
    try { fs.unlinkSync(lockPath); } catch (_) {}
  }
}

function appendLedger(filePath, report, opts = {}) {
  const p = path.resolve(filePath);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  return withFileLock(p, () => {
    const existing = readLedger(p);
    let last = null;
    for (const r of existing) { if (r && !r._corrupt && r.record_sha256) last = r; }
    const seq = last && typeof last.seq === 'number' ? last.seq + 1 : 1;
    const rec = {
      seq,
      type: 'run',
      run_id: report.run_id || null,
      finished_at: report.finished_at || new Date().toISOString(),
      repo: report.repo || null,
      verdict: report.verdict || null,
      reason_code: report.reason_code == null ? null : report.reason_code,
      reason: report.reason || '',
      operator: report.operator || null,
      models: report.models || null,
      policy_sha256: report.policy_sha256 || null,
      pack: report.pack ? { id: report.pack.id, version: report.pack.version, sha256: report.pack.sha256 } : null,
      base_commit: report.base_commit || null,
      patch_sha256: report.patch_sha256 || null,
      targets: (report.targets || []).map(t => ({ id: t.id, pre: t.pre, post: t.post })),
      tests: report.tests ? {
        verdict: report.tests.verdict,
        exit_code: report.tests.exit_code == null ? null : report.tests.exit_code,
        red_green_verified: !!report.tests.red_green_verified,
      } : null,
      rollback: report.rollback || null,
      prev_sha256: last ? last.record_sha256 : null,
      checks: ((report.policy_checks && report.policy_checks.violations) || []).map(v => v.code),
      loop_id: report.loop_id || null,
      round: report.round == null ? null : report.round,
      mr_id: opts.mr || report.mr_id || process.env.PATCHGATE_MR_ID || null,
      mode: report.target_mode || null,
      changed_files: Array.isArray(report.changed_files) ? report.changed_files.length : null,
      suppressed_count: Array.isArray(report.suppressed) ? report.suppressed.length : null,
      advisory: !!report.builtin_advisory,
      test_selection_mode: (report.test_selection && report.test_selection.mode) || null,
    };
    rec.record_sha256 = hashBody(rec);
    const priv = opts.privateKey ? resolveKeyMaterial(opts.privateKey, 'Ed25519 私钥') : null;
    const key = opts.key || opts.signKey || null;
    if (priv) { rec.sig_alg = SIG_ALG_ED25519; rec.sig = signEd25519(rec.record_sha256, priv); }
    else if (key) { rec.sig_alg = SIG_ALG; rec.sig = signHash(rec.record_sha256, key); }
    fs.appendFileSync(p, JSON.stringify(rec) + '\n');
    return rec;
  }, opts);
}

// 人工评审留痕：对 verdict=REVIEW 的运行记录追加 approve/reject，进同一哈希链（可选签名）。
// refSeq/refRunId 必须命中一条真实 run 记录且其 verdict=REVIEW，防止对不存在/已通过的运行挂空审批。
function appendReview(filePath, opts = {}) {
  const p = path.resolve(filePath);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const decision = String(opts.decision || '').toLowerCase();
  if (!['approve', 'reject'].includes(decision)) throw new Error('decision 必须是 approve/reject');
  const reviewer = String(opts.reviewer || process.env.PATCHGATE_REVIEWER || process.env.USERNAME || process.env.USER || 'unknown').trim() || 'unknown';
  return withFileLock(p, () => {
    const existing = readLedger(p);
    let last = null;
    for (const r of existing) { if (r && !r._corrupt && r.record_sha256) last = r; }
    const seq = last && typeof last.seq === 'number' ? last.seq + 1 : 1;
    const runs = existing.filter(r => r && !r._corrupt && (r.type || 'run') === 'run');
    const ref = opts.refSeq != null
      ? runs.find(r => r.seq === Number(opts.refSeq))
      : (opts.runId ? runs.filter(r => r.run_id === opts.runId).pop() : null);
    if (!ref) throw new Error('未找到要评审的运行记录（用 --seq 或 --run-id 定位）');
    if (ref.verdict !== 'REVIEW') throw new Error('运行记录 seq=' + ref.seq + ' 的 verdict=' + ref.verdict + '，只有 REVIEW 记录需要人工评审');
    const rec = {
      seq, type: 'human_review',
      run_id: ref.run_id, ref_seq: ref.seq,
      reviewed_at: new Date().toISOString(),
      repo: ref.repo || null,
      decision, reviewer,
      reason: String(opts.reason || ''),
      prev_sha256: last ? last.record_sha256 : null,
    };
    rec.record_sha256 = hashBody(rec);
    const priv = opts.privateKey ? resolveKeyMaterial(opts.privateKey, 'Ed25519 私钥') : null;
    const key = opts.key || opts.signKey || null;
    if (priv) { rec.sig_alg = SIG_ALG_ED25519; rec.sig = signEd25519(rec.record_sha256, priv); }
    else if (key) { rec.sig_alg = SIG_ALG; rec.sig = signHash(rec.record_sha256, key); }
    fs.appendFileSync(p, JSON.stringify(rec) + '\n');
    return rec;
  }, opts);
}

// 查询某次运行（seq 或 run_id）的最新人审结论；无审批返回 null。
function latestReview(filePath, q = {}) {
  const all = readLedger(filePath).filter(r => r && !r._corrupt && r.type === 'human_review');
  const hits = all.filter(r => (q.refSeq != null ? r.ref_seq === Number(q.refSeq) : true) && (q.runId ? r.run_id === q.runId : true));
  return hits.length ? hits[hits.length - 1] : null;
}

function queryLedger(filePath, q = {}) {
  const all = readLedger(filePath);
  return all.filter(r => {
    if (r._corrupt) return false;
    if (q.target && !(r.targets || []).some(t => String(t.id).includes(q.target) || q.target.includes(String(t.id)))) return false;
    if (q.verdict && r.verdict !== q.verdict) return false;
    if (q.run_id && r.run_id !== q.run_id) return false;
    if (q.since && String(r.finished_at || '') < q.since) return false;
    if (q.until && String(r.finished_at || '') > q.until) return false;
    if (q.model && !JSON.stringify(r.models || '').includes(q.model)) return false;
    if (q.mr && String(r.mr_id || '') !== String(q.mr)) return false;
    if (q.mode && r.mode !== q.mode) return false;
    if (q.loop_id && r.loop_id !== q.loop_id) return false;
    if (q.check && !(r.checks || []).includes(q.check)) return false;
    return true;
  }).slice(0, q.limit > 0 ? q.limit : undefined);
}

const CHEAT_CHECKS = new Set([
  'TEST_DISABLED', 'TEST_DELETED', 'TEST_MODIFIED', 'ASSERTIONS_WEAKENED', 'BINARY_FILE',
  'FORMATTING_ONLY', 'FORBIDDEN_PATH', 'SKIPPED_TESTS', 'FORBIDDEN_TEST_FLAG', 'FORBIDDEN_TEST_CMD',
  'RED_GREEN_NO_TEST', 'RED_GREEN_APPLY', 'RED_GREEN_NOT_RED',
]);

function bump(map, key) { map[key] = (map[key] || 0) + 1; }

// 误报人工标注 sidecar：不写入哈希链台账本身，避免追加标注破坏审计链。
// 结构：{ "<run_id>": { false_positive: true|false, reason: "...", labeled_at: "ISO" } }
function readLabels(filePath) {
  const p = path.resolve(filePath) + '.labels.json';
  if (!fs.existsSync(p)) return {};
  try {
    const o = JSON.parse(fs.readFileSync(p, 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch (e) { return {}; }
}

function writeLabel(filePath, runId, opts = {}) {
  const p = path.resolve(filePath);
  if (!runId) throw new Error('缺少 --run-id');
  if (typeof opts.false_positive !== 'boolean') throw new Error('false_positive 必须是布尔值');
  if (!readLedger(p).some(r => r && !r._corrupt && r.run_id === runId)) {
    throw new Error('台账中不存在 run_id: ' + runId);
  }
  const lp = p + '.labels.json';
  const labels = readLabels(p);
  const entry = { false_positive: opts.false_positive, reason: opts.reason || '', labeled_at: new Date().toISOString() };
  labels[runId] = entry;
  const tmp = lp + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(labels, null, 2) + '\n');
  fs.renameSync(tmp, lp);
  return entry;
}

const pct = (a, b) => b ? Math.round((a / b) * 10000) / 100 : 0;

// 聚合一组台账记录；first-pass 分组口径：
//   1) 有 mr_id → 按 MR 分组（diff 模式多日观测的主口径）
//   2) 无 mr_id 但有 targets → 按 targets 集合分组（resolve 模式历史口径，保持兼容）
//   3) 均无 → 按 run_id 各自独立（避免把所有无目标 MR 错并成一组）
function groupKey(r) {
  if (r.mr_id) return 'mr:' + String(r.mr_id);
  const tgts = (r.targets || []).map(t => String(t.id)).sort().join(',');
  if (tgts) return tgts;
  return 'run:' + String(r.run_id || r.seq);
}

function aggregateRows(rows, labels) {
  const total = rows.length;
  const pass = rows.filter(r => r.verdict === 'PASS').length;
  const fail = total - pass;
  const reason_codes = {}, check_codes = {}, by_target = {}, by_pack = {}, by_model = {};
  let cheat_interceptions = 0, suppressed_records = 0, labeled = 0, labeled_fp = 0;
  for (const r of rows) {
    if (r.reason_code != null) bump(reason_codes, String(r.reason_code));
    for (const c of (r.checks || [])) {
      bump(check_codes, c);
      if (CHEAT_CHECKS.has(c)) cheat_interceptions++;
    }
    if (r.pack && r.pack.id) bump(by_pack, r.pack.id);
    const m = r.models && (r.models.fixer || r.models);
    if (m) bump(by_model, typeof m === 'string' ? m : JSON.stringify(m));
    if ((r.suppressed_count || 0) > 0) suppressed_records++;
    const lab = labels && labels[r.run_id];
    if (lab && typeof lab.false_positive === 'boolean') {
      labeled++;
      if (lab.false_positive) labeled_fp++;
    }
    for (const t of (r.targets || [])) {
      const k = String(t.id);
      if (!by_target[k]) by_target[k] = { attempts: 0, pass: 0, fail: 0, reason_codes: {} };
      by_target[k].attempts++;
      by_target[k][r.verdict === 'PASS' ? 'pass' : 'fail']++;
      if (r.reason_code != null) bump(by_target[k].reason_codes, String(r.reason_code));
    }
  }
  // 组内按时间排序，保证 first-pass 判定不依赖台账写入顺序
  const groups = new Map();
  for (const r of rows) {
    const sig = groupKey(r);
    if (!groups.has(sig)) groups.set(sig, []);
    groups.get(sig).push(r);
  }
  let firstPass = 0, retryGroups = 0, retrySuccess = 0, r2Cases = 0, r2Pass = 0;
  for (const list of groups.values()) {
    const sorted = list.slice().sort((a, b) => String(a.finished_at || '').localeCompare(String(b.finished_at || '')));
    if (sorted[0].verdict === 'PASS') firstPass++;
    else {
      retryGroups++;
      if (sorted.slice(1).some(r => r.verdict === 'PASS')) retrySuccess++;
      if (sorted.length >= 2) { r2Cases++; if (sorted[1].verdict === 'PASS') r2Pass++; }
    }
  }
  const top_failure_modes = Object.entries(check_codes)
    .map(([code, count]) => ({ code, count, share: pct(count, fail || total) }))
    .sort((a, b) => b.count - a.count);
  return {
    total, pass, fail,
    pass_rate: pct(pass, total),
    interception_rate: pct(fail, total),
    first_pass_rate: pct(firstPass, groups.size),
    retry_success_rate: pct(retrySuccess, retryGroups),
    r2_uplift: pct(r2Pass, r2Cases),
    first_pass_count: firstPass,
    target_groups: groups.size,
    cheat_interceptions,
    suppressed_records,
    suppression_rate: pct(suppressed_records, total),
    false_positive_labeled: labeled,
    false_positive_confirmed: labeled_fp,
    false_positive_rate: labeled ? pct(labeled_fp, labeled) : null,
    rollback_count: rows.filter(r => r.rollback === 'discarded-isolated-worktree' || r.rollback === 'rollback-failed').length,
    reason_codes, check_codes, top_failure_modes,
    by_target, by_pack, by_model,
  };
}

function statsLedger(filePath, q = {}) {
  // 人审记录不参与通过率/拦截率等观测口径，只统计运行记录
  const rows = queryLedger(filePath, q).filter(r => (r.type || 'run') === 'run');
  const labels = q.labels === false ? {} : readLabels(filePath);
  const base = aggregateRows(rows, labels);

  // 按 MR 聚合（多日观测视图）
  const mrList = new Map();
  for (const r of rows) if (r.mr_id) {
    const k = String(r.mr_id);
    if (!mrList.has(k)) mrList.set(k, []);
    mrList.get(k).push(r);
  }
  const by_mr = {};
  for (const [k, list] of mrList) {
    const sorted = list.slice().sort((a, b) => String(a.finished_at || '').localeCompare(String(b.finished_at || '')));
    const rc = {};
    for (const r of list) if (r.reason_code != null) bump(rc, String(r.reason_code));
    by_mr[k] = {
      attempts: list.length,
      pass: list.filter(r => r.verdict === 'PASS').length,
      fail: list.filter(r => r.verdict !== 'PASS').length,
      first_verdict: sorted[0] ? sorted[0].verdict : null,
      modes: [...new Set(list.map(r => r.mode).filter(Boolean))],
      reason_codes: rc,
    };
  }

  // 按模式聚合
  const by_mode = {};
  for (const m of ['resolve', 'diff']) {
    const sub = rows.filter(r => r.mode === m);
    if (sub.length) by_mode[m] = aggregateRows(sub, labels);
  }

  // 按日趋势
  const dayMap = new Map();
  for (const r of rows) {
    const date = String(r.finished_at || '').slice(0, 10) || 'unknown';
    if (!dayMap.has(date)) dayMap.set(date, []);
    dayMap.get(date).push(r);
  }
  const daily = [...dayMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, list]) => {
    const s = aggregateRows(list, labels);
    return {
      date, total: s.total, pass: s.pass, fail: s.fail,
      pass_rate: s.pass_rate, interception_rate: s.interception_rate,
      first_pass_rate: s.first_pass_rate, cheat_interceptions: s.cheat_interceptions,
      suppressed_records: s.suppressed_records, suppression_rate: s.suppression_rate,
      false_positive_rate: s.false_positive_rate, false_positive_labeled: s.false_positive_labeled,
      false_positive_confirmed: s.false_positive_confirmed,
    };
  });

  return Object.assign({}, base, {
    by_mr, by_mode, daily,
    mr_count: Object.keys(by_mr).length,
    day_count: daily.length,
    label_coverage: base.total ? pct(base.false_positive_labeled, base.total) : 0,
  });
}

function verifyLedger(filePath, opts = {}) {
  const all = readLedger(filePath);
  const errors = [];
  const key = opts.key || opts.signKey || null;
  let pub = null;
  try { pub = opts.publicKey ? resolveKeyMaterial(opts.publicKey, '公钥') : null; }
  catch (e) { errors.push(e.message); }
  let prev = null, seq = 0, count = 0, signed = 0;
  all.forEach((r, i) => {
    const line = i + 1;
    if (r._corrupt) { errors.push('第 ' + line + ' 行损坏（非 JSON）'); return; }
    count++;
    seq++;
    if (r.seq !== seq) errors.push('第 ' + line + ' 行 seq 不连续：期望 ' + seq + '，实际 ' + r.seq);
    if (r.prev_sha256 !== prev) errors.push('第 ' + line + ' 行 prev_sha256 链断裂');
    const h = hashBody(r);
    if (r.record_sha256 !== h) errors.push('第 ' + line + ' 行 record_sha256 校验失败');
    if (r.sig) {
      signed++;
      // 历史记录无 sig_alg 时按 hmac-sha256 兼容；同一台账可混合 HMAC 与 Ed25519（迁移期）
      const alg = r.sig_alg || SIG_ALG;
      if (alg === SIG_ALG_ED25519) {
        // 不提供公钥时允许只验哈希链；显式 --require-signatures 才 fail-closed
        if (!pub) { if (opts.requireSignatures) errors.push('第 ' + line + ' 行 Ed25519 签名缺少公钥（--public-key 或 PATCHGATE_LEDGER_PUBKEY）'); }
        else if (!verifyEd25519(r.record_sha256, pub, r.sig)) errors.push('第 ' + line + ' 行 Ed25519 签名校验失败');
      } else if (alg === SIG_ALG) {
        if (!key) { if (opts.requireSignatures) errors.push('第 ' + line + ' 行 HMAC 签名缺少密钥（--key-env 或 PATCHGATE_LEDGER_KEY）'); }
        else if (r.sig !== signHash(r.record_sha256, key)) errors.push('第 ' + line + ' 行 HMAC 签名校验失败');
      } else {
        errors.push('第 ' + line + ' 行 sig_alg 不支持: ' + r.sig_alg);
      }
    } else if (key || pub) {
      errors.push('第 ' + line + ' 行缺少签名');
    }
    prev = r.record_sha256 || null;
  });
  if (opts.requireSignatures && signed === 0) errors.push('要求签名但台账中无签名记录');
  if (opts.requireSignatures && signed !== count) errors.push('台账并非全部记录都有签名（' + signed + '/' + count + '）');
  return { ok: errors.length === 0, count, signed, errors };
}

module.exports = {
  appendLedger, appendReview, latestReview, readLedger, queryLedger, verifyLedger, statsLedger, readLabels, writeLabel,
  hashBody, signHash, signEd25519, verifyEd25519, resolveKeyMaterial, generateKeypair, keyFingerprint,
  SIG_ALG, SIG_ALG_ED25519, CHEAT_CHECKS,
};
