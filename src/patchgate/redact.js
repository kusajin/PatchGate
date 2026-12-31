'use strict';
// 报告脱敏：禁止明文密钥进入 report.json / report.md / 台账 / PR 评论
// 复用 galamoth 的指纹化口径：只保留 sha256 前 8 位，不回写明文。
const crypto = require('crypto');

const KEEP_KEYS = new Set([
  'patch_sha256', 'policy_sha256', 'record_sha256', 'prev_sha256', 'sha256',
  'run_id', 'started_at', 'finished_at', 'at', 'stage', 'status', 'code',
  'verdict', 'reason_code', 'rollback', 'ledger', 'pre', 'post', 'exit_code',
  'seq', 'run', 'failures', 'errors', 'skipped', 'added_lines', 'removed_lines',
  'changed_lines', 'noise_ratio', 'red_green_verified', 'red_green_required',
  'blocking', 'high', 'critical', 'total', 'timeout_min', 'line', 'open', 'close',
]);

function fingerprint(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 8);
}

function redactString(input) {
  if (typeof input !== 'string') return input;
  let s = input;
  // 1) key=value / key: "value" 形式的凭据
  s = s.replace(/([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth|bearer|credential)[A-Za-z0-9_.-]*\s*[:=]\s*)(["']?)([^\s"',;}\]]{4,})\2/gi,
    (m, prefix, quote, val) => prefix + quote + '<redacted:' + fingerprint(val) + '>' + quote);
  // 2) 常见平台凭据前缀
  s = s.replace(/\b(AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    m => '<redacted:' + fingerprint(m) + '>');
  // 3) Bearer <token>
  s = s.replace(/\b(Bearer\s+)([^\s"',;}\]]{8,})/gi,
    (m, prefix, val) => prefix + '<redacted:' + fingerprint(val) + '>');
  // 4) 带引号的高熵混合字面量（排除 40/64 位十六进制哈希与纯路径/普通标识符）
  s = s.replace(/(["'])([A-Za-z0-9+/=_-]{16,})\1/g, (m, q, v) => {
    if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/i.test(v)) return m;
    if (!/[A-Z]/.test(v) || !/[a-z]/.test(v) || !/[0-9]/.test(v)) return m;
    return q + '<redacted:' + fingerprint(v) + '>' + q;
  });
  // 5) 含符号的独立高熵字面量（如测试日志/编译输出中回显的 qaz7ZR3!pvLm9x@2wY）
  s = s.replace(/(^|[\s"':=])([A-Za-z0-9!@#$%^&*+_?~=-]{16,})(?=[\s"',;}\]]|$)/g, (m, pre, v) => {
    if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/i.test(v)) return m;
    if (!/[A-Z]/.test(v) || !/[a-z]/.test(v) || !/[0-9]/.test(v)) return m;
    if (!/[!@#$%^&*?~]/.test(v)) return m;
    return pre + '<redacted:' + fingerprint(v) + '>';
  });
  return s;
}

function redactDeep(v, depth) {
  const d = depth || 0;
  if (d > 12 || v == null) return v;
  if (typeof v === 'string') return redactString(v);
  if (Array.isArray(v)) return v.map(x => redactDeep(x, d + 1));
  if (typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) {
      out[k] = KEEP_KEYS.has(k) ? v[k] : redactDeep(v[k], d + 1);
    }
    return out;
  }
  return v;
}

module.exports = { redactString, redactDeep, fingerprint };
