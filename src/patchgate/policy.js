'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseYaml } = require('./yaml');
const { validateSelection } = require('./test-selection');

const DEFAULT_POLICY = {
  version: 1,
  targets: { source: 'manifest', require_preexisting: true, mode: 'resolve' },
  scanners: [{ id: 'galamoth-scan' }],
  tests: {
    required: true,
    cmd: null,
    timeout_min: 15,
    forbid_skipped: true,
    detect_weakened_tests: true,
    red_green_required: false,
    forbid_modify_existing_tests: true,
    // 修改已有测试文件的判定模式：enforce=硬阻断（默认，防 AI 改测试作弊）；advisory=不阻断，记入人审风险清单 TEST_MODIFIED（供合法重构走 REVIEW→approve）
    test_modification: 'enforce',
    forbidden_test_cmd_flags: ['-DskipTests', '-Dmaven.test.skip', '-am'],
    selection: { mode: 'static' },
    mutation: { enabled: false, max_mutants: 8, min_score: 60, timeout_min: 3, mode: 'enforce' },
  },
  forbidden_paths: ['**/pom.xml', '**/build.gradle', '**/build.gradle.kts', '.github/**', '**/package-lock.json', '**/pnpm-lock.yaml', '**/yarn.lock'],
  allowed_paths: null,
  thresholds: { max_new_critical: 0, max_new_high: 0, max_new_files: null, max_changed_lines: null, max_hunks: null, max_file_bytes: null },
  // PRD §20 六层判定的可执行键（L1 细节 / L3 契约与行为 / L5 安全不变量与反规避）
  scope: { default_deny: false },
  invariants: { enabled: true, mode: 'enforce' },
  anti_evasion: { enabled: true, mode: 'advisory' },
  contract_check: { enabled: true, mode: 'enforce' },
  artifact: { forbid_symlink: true, max_file_bytes: null },
  // L6 人审开关：auto=全自动（默认）；required=机械检查通过后仍需人审放行（exit 9）；on_risk=命中风险清单才要人审
  human_review: {
    mode: 'auto',
    risk_checks: ['CONTRACT_CHANGED', 'BEHAVIOR_SIDE_EFFECT', 'EVASION_SUSPECTED', 'SECURITY_INVARIANT_REVIEW', 'RED_GREEN_COMPILE', 'ARTIFACT_ANOMALY', 'TEST_MODIFIED'],
  },
  rollback: { mode: 'auto' },
  ledger: { path: null, sign_key_env: 'PATCHGATE_LEDGER_KEY' },
  models: {
    fixer_allowlist: [],
    verifier_allowlist: [],
    require_strong_verifier: false,
    require_cross_model: false,
  },
  suppressions: [],
  pack: null,
};

function clone(o) { return JSON.parse(JSON.stringify(o)); }
function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
// 严格 ISO 日期：YYYY-MM-DD 或带时区的 ISO 8601 日期时间，拒绝 Date.parse 的宽松回退（如 "2027-02-30" / "not-a-date"）
function validIsoDate(s) {
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2}))?$/);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const h = m[4] == null ? 0 : Number(m[4]);
  const mi = m[5] == null ? 0 : Number(m[5]);
  const sec = m[6] == null ? 0 : Number(m[6]);
  if (h > 23 || mi > 59 || sec > 59) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) return false;
  return Number.isFinite(Date.parse(String(s)));
}
function deepMerge(base, over) {
  const out = clone(base);
  if (!isObj(over)) return out;
  for (const k of Object.keys(over)) {
    if (isObj(over[k]) && isObj(out[k])) out[k] = deepMerge(out[k], over[k]);
    else out[k] = clone(over[k]);
  }
  return out;
}

// 与 schema/policy.schema.json 保持同步；未知字段拒绝运行（fail-closed）
const ALLOWED_KEYS = {
  root: ['version', 'pack', 'targets', 'scanners', 'tests', 'forbidden_paths', 'allowed_paths', 'thresholds', 'rollback', 'ledger', 'models', 'suppressions', 'scope', 'invariants', 'anti_evasion', 'contract_check', 'artifact', 'human_review'],
  suppression: ['ruleId', 'file', 'line', 'reason', 'expires'],
  targets: ['source', 'require_preexisting', 'ids', 'mode'],
  tests: ['required', 'cmd', 'timeout_min', 'forbid_skipped', 'detect_weakened_tests', 'red_green_required', 'forbid_modify_existing_tests', 'test_modification', 'forbidden_test_cmd_flags', 'selection', 'mutation'],
  selection: ['mode', 'rules', 'cmd_template', 'module_marker', 'fallback_cmd', 'max_cmds'],
  mutation: ['enabled', 'max_mutants', 'min_score', 'timeout_min', 'mode'],
  thresholds: ['max_new_critical', 'max_new_high', 'max_new_files', 'max_changed_lines', 'max_hunks', 'max_file_bytes'],
  scope: ['default_deny'],
  invariants: ['enabled', 'mode'],
  anti_evasion: ['enabled', 'mode'],
  contract_check: ['enabled', 'mode'],
  artifact: ['forbid_symlink', 'max_file_bytes'],
  human_review: ['mode', 'risk_checks'],
  rollback: ['mode'],
  ledger: ['path', 'sign_key_env'],
  models: ['fixer_allowlist', 'verifier_allowlist', 'require_strong_verifier', 'require_cross_model'],
};
const CHECK_MODES = ['enforce', 'advisory'];
const HUMAN_REVIEW_MODES = ['auto', 'required', 'on_risk'];
const DEFAULT_RISK_CHECKS = ['CONTRACT_CHANGED', 'BEHAVIOR_SIDE_EFFECT', 'EVASION_SUSPECTED', 'SECURITY_INVARIANT_REVIEW', 'RED_GREEN_COMPILE', 'ARTIFACT_ANOMALY', 'TEST_MODIFIED'];
function unknownKeys(obj, section) {
  return Object.keys(obj).filter(k => !ALLOWED_KEYS[section].includes(k)).map(k => section + '.' + k);
}

function validatePolicy(p) {
  const errors = [];
  if (!isObj(p)) return ['policy 必须是对象'];
  errors.push(...unknownKeys(p, 'root'));
  if (p.version !== 1) errors.push('version 必须为 1');
  if (p.targets != null) {
    if (!isObj(p.targets)) errors.push('targets 必须是对象');
    else {
      errors.push(...unknownKeys(p.targets, 'targets'));
      if (p.targets.source != null && !['manifest', 'sarif', 'ids'].includes(p.targets.source)) errors.push('targets.source 必须是 manifest/sarif/ids');
      if (p.targets.require_preexisting != null && typeof p.targets.require_preexisting !== 'boolean') errors.push('targets.require_preexisting 必须是布尔值');
      if (p.targets.ids != null && (!Array.isArray(p.targets.ids) || p.targets.ids.some(x => typeof x !== 'string'))) errors.push('targets.ids 必须是字符串数组');
      if (p.targets.mode != null && !['resolve', 'diff'].includes(p.targets.mode)) errors.push('targets.mode 必须是 resolve/diff');
    }
  }
  if (p.scanners != null) {
    if (!Array.isArray(p.scanners) || p.scanners.some(s => !isObj(s) || !s.id || typeof s.id !== 'string')) errors.push('scanners 必须是含 id 的对象数组');
    else for (const s of p.scanners) {
      if (s.type != null && !['semgrep', 'gitleaks', 'trivy', 'osv'].includes(s.type)) errors.push('scanners[].type 必须是 semgrep/gitleaks/trivy/osv');
      if (s.format != null && !['sarif', 'semgrep', 'gitleaks', 'trivy', 'osv'].includes(s.format)) errors.push('scanners[].format 非法');
      if (s.config != null && typeof s.config !== 'string') errors.push('scanners[].config 必须是字符串');
      if (s.cmd != null && typeof s.cmd !== 'string') errors.push('scanners[].cmd 必须是字符串');
      if (s.out != null && typeof s.out !== 'string') errors.push('scanners[].out 必须是字符串');
      if (s.timeout_min != null && !(typeof s.timeout_min === 'number' && s.timeout_min > 0)) errors.push('scanners[].timeout_min 必须是正数');
      if (s.mode != null && !['enforce', 'advisory'].includes(s.mode)) errors.push('scanners[].mode 必须是 enforce/advisory');
    }
  }
  if (p.suppressions != null) {
    if (!Array.isArray(p.suppressions)) errors.push('suppressions 必须是数组');
    else p.suppressions.forEach((s, i) => {
      if (!isObj(s)) { errors.push('suppressions[' + i + '] 必须是对象'); return; }
      errors.push(...unknownKeys(s, 'suppression').map(k => 'suppressions[' + i + '].' + k.split('.')[1]));
      if (!s.ruleId || typeof s.ruleId !== 'string') errors.push('suppressions[' + i + '].ruleId 必填字符串');
      if (!s.file || typeof s.file !== 'string') errors.push('suppressions[' + i + '].file 必填 glob 字符串');
      if (s.line != null && !(typeof s.line === 'number' && s.line >= 0)) errors.push('suppressions[' + i + '].line 必须是非负数字');
      if (s.reason != null && typeof s.reason !== 'string') errors.push('suppressions[' + i + '].reason 必须是字符串');
      if (s.expires != null && !validIsoDate(s.expires)) errors.push('suppressions[' + i + '].expires 必须是合法 ISO 日期字符串（YYYY-MM-DD 或 ISO 8601 日期时间）');
    });
  }
  if (!isObj(p.tests)) errors.push('tests 必须是对象');
  else {
    errors.push(...unknownKeys(p.tests, 'tests'));
    const selMode = p.tests.selection && p.tests.selection.mode ? p.tests.selection.mode : 'static';
    if (p.tests.required !== false && !p.tests.cmd && selMode === 'static') errors.push('tests.required=true 且 selection.mode=static 时必须提供 tests.cmd');
    if (p.tests.cmd != null && typeof p.tests.cmd !== 'string') errors.push('tests.cmd 必须是字符串');
    if (p.tests.timeout_min != null && !(typeof p.tests.timeout_min === 'number' && p.tests.timeout_min > 0)) errors.push('tests.timeout_min 必须是正数');
    for (const k of ['required', 'forbid_skipped', 'detect_weakened_tests', 'red_green_required', 'forbid_modify_existing_tests']) {
      if (p.tests[k] != null && typeof p.tests[k] !== 'boolean') errors.push('tests.' + k + ' 必须是布尔值');
    }
    if (p.tests.test_modification != null && !CHECK_MODES.includes(p.tests.test_modification)) errors.push('tests.test_modification 必须是 enforce/advisory');
    if (p.tests.forbidden_test_cmd_flags != null && (!Array.isArray(p.tests.forbidden_test_cmd_flags) || p.tests.forbidden_test_cmd_flags.some(x => typeof x !== 'string'))) errors.push('tests.forbidden_test_cmd_flags 必须是字符串数组');
    if (p.tests.selection != null) {
      if (!isObj(p.tests.selection)) errors.push('tests.selection 必须是对象');
      else errors.push(...validateSelection(p.tests.selection).map(e => 'tests.' + e));
    }
    if (p.tests.mutation != null) {
      if (!isObj(p.tests.mutation)) errors.push('tests.mutation 必须是对象');
      else {
        errors.push(...unknownKeys(p.tests.mutation, 'mutation').map(e => 'tests.' + e));
        const m = p.tests.mutation;
        if (m.enabled != null && typeof m.enabled !== 'boolean') errors.push('tests.mutation.enabled 必须是布尔值');
        if (m.max_mutants != null && !(Number.isInteger(m.max_mutants) && m.max_mutants > 0 && m.max_mutants <= 50)) errors.push('tests.mutation.max_mutants 必须是 1..50 的整数');
        if (m.min_score != null && !(typeof m.min_score === 'number' && m.min_score >= 0 && m.min_score <= 100)) errors.push('tests.mutation.min_score 必须是 0..100 的数字');
        if (m.timeout_min != null && !(typeof m.timeout_min === 'number' && m.timeout_min > 0)) errors.push('tests.mutation.timeout_min 必须是正数');
        if (m.mode != null && !['enforce', 'advisory'].includes(m.mode)) errors.push('tests.mutation.mode 必须是 enforce/advisory');
      }
    }
  }
  if (p.forbidden_paths != null && (!Array.isArray(p.forbidden_paths) || p.forbidden_paths.some(x => typeof x !== 'string'))) errors.push('forbidden_paths 必须是字符串数组');
  if (p.allowed_paths != null && (!Array.isArray(p.allowed_paths) || p.allowed_paths.some(x => typeof x !== 'string'))) errors.push('allowed_paths 必须是字符串数组');
  if (p.thresholds != null) {
    if (!isObj(p.thresholds)) errors.push('thresholds 必须是对象');
    else {
      errors.push(...unknownKeys(p.thresholds, 'thresholds'));
      for (const k of ['max_new_critical', 'max_new_high', 'max_new_files', 'max_changed_lines', 'max_hunks']) {
        if (p.thresholds[k] != null && !(typeof p.thresholds[k] === 'number' && p.thresholds[k] >= 0)) errors.push('thresholds.' + k + ' 必须是非负数字');
      }
      if (p.thresholds.max_file_bytes != null && !(typeof p.thresholds.max_file_bytes === 'number' && p.thresholds.max_file_bytes > 0)) errors.push('thresholds.max_file_bytes 必须是正数');
    }
  }
  for (const sect of ['scope', 'invariants', 'anti_evasion', 'contract_check', 'artifact', 'human_review']) {
    if (p[sect] == null) continue;
    if (!isObj(p[sect])) { errors.push(sect + ' 必须是对象'); continue; }
    errors.push(...unknownKeys(p[sect], sect));
  }
  if (p.scope && p.scope.default_deny != null && typeof p.scope.default_deny !== 'boolean') errors.push('scope.default_deny 必须是布尔值');
  for (const sect of ['invariants', 'anti_evasion', 'contract_check']) {
    const s = p[sect];
    if (!s) continue;
    if (s.enabled != null && typeof s.enabled !== 'boolean') errors.push(sect + '.enabled 必须是布尔值');
    if (s.mode != null && !CHECK_MODES.includes(s.mode)) errors.push(sect + '.mode 必须是 enforce/advisory');
  }
  if (p.artifact) {
    if (p.artifact.forbid_symlink != null && typeof p.artifact.forbid_symlink !== 'boolean') errors.push('artifact.forbid_symlink 必须是布尔值');
    if (p.artifact.max_file_bytes != null && !(typeof p.artifact.max_file_bytes === 'number' && p.artifact.max_file_bytes > 0)) errors.push('artifact.max_file_bytes 必须是正数');
  }
  if (p.human_review) {
    if (p.human_review.mode != null && !HUMAN_REVIEW_MODES.includes(p.human_review.mode)) errors.push('human_review.mode 必须是 auto/required/on_risk');
    if (p.human_review.risk_checks != null && (!Array.isArray(p.human_review.risk_checks) || p.human_review.risk_checks.some(x => typeof x !== 'string'))) errors.push('human_review.risk_checks 必须是字符串数组');
  }
  if (p.rollback != null) {
    if (!isObj(p.rollback)) errors.push('rollback 必须是对象');
    else {
      errors.push(...unknownKeys(p.rollback, 'rollback'));
      if (p.rollback.mode != null && !['auto', 'manual', 'none'].includes(p.rollback.mode)) errors.push('rollback.mode 必须是 auto/manual/none');
    }
  }
  if (p.ledger != null) {
    if (!isObj(p.ledger)) errors.push('ledger 必须是对象');
    else {
      errors.push(...unknownKeys(p.ledger, 'ledger'));
      if (p.ledger.path != null && typeof p.ledger.path !== 'string') errors.push('ledger.path 必须是字符串');
      if (p.ledger.sign_key_env != null && typeof p.ledger.sign_key_env !== 'string') errors.push('ledger.sign_key_env 必须是字符串');
    }
  }
  if (p.models != null) {
    if (!isObj(p.models)) errors.push('models 必须是对象');
    else {
      errors.push(...unknownKeys(p.models, 'models'));
      for (const k of ['fixer_allowlist', 'verifier_allowlist']) {
        if (p.models[k] != null && (!Array.isArray(p.models[k]) || p.models[k].some(x => typeof x !== 'string' || !x.trim()))) {
          errors.push('models.' + k + ' 必须是非空字符串数组');
        }
      }
      for (const k of ['require_strong_verifier', 'require_cross_model']) {
        if (p.models[k] != null && typeof p.models[k] !== 'boolean') errors.push('models.' + k + ' 必须是布尔值');
      }
    }
  }
  if (p.pack != null && !(typeof p.pack === 'string' || isObj(p.pack))) errors.push('pack 必须是字符串或对象');
  return errors;
}

// 交叉验证策略约束：仅在显式提供模型时生效，基础 run（模型信息缺失）不阻断（FR-09 AC）
function validateModelsConstraints(policy, opts = {}) {
  const m = (policy && policy.models) || {};
  const fixers = Array.isArray(opts.fixers) ? opts.fixers.map(x => String(x || '').trim()).filter(Boolean) : [];
  const verifier = opts.verifier == null ? null : String(opts.verifier).trim() || null;
  const errors = [];
  if (m.fixer_allowlist && m.fixer_allowlist.length) {
    for (const f of fixers) if (!m.fixer_allowlist.includes(f)) errors.push('fixer 模型不在 allowlist: ' + f);
  }
  if (m.verifier_allowlist && m.verifier_allowlist.length && verifier && !m.verifier_allowlist.includes(verifier)) {
    errors.push('verifier 模型不在 allowlist: ' + verifier);
  }
  if (m.require_cross_model && new Set(fixers).size < 2) {
    errors.push('require_cross_model=true 时至少需要 2 个不同 fixer 模型');
  }
  if (m.require_strong_verifier) {
    if (!verifier) errors.push('require_strong_verifier=true 时必须提供独立 verifier 模型');
    else if (fixers.includes(verifier)) errors.push('require_strong_verifier=true 时 verifier 不能与 fixer 同模型（自证）: ' + verifier);
  }
  return errors;
}

function parsePolicyText(text, filePath) {
  const ext = String(filePath || '').toLowerCase();
  if (ext.endsWith('.json')) return JSON.parse(text);
  return parseYaml(text);
}

function loadPolicy(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const raw = parsePolicyText(text, filePath);
  if (!isObj(raw)) throw new Error('policy 文件不是对象: ' + filePath);
  const merged = deepMerge(DEFAULT_POLICY, raw);
  const errors = validatePolicy(merged);
  if (errors.length) throw new Error('policy 校验失败: ' + errors.join('; '));
  return { policy: merged, raw, sha256: crypto.createHash('sha256').update(text).digest('hex'), file: path.resolve(filePath) };
}

function resolvePolicyPath(repoRoot, explicit) {
  if (explicit) return path.resolve(explicit);
  for (const name of ['patchgate.yml', 'patchgate.yaml', 'patchgate.json']) {
    const p = path.join(repoRoot, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

module.exports = { DEFAULT_POLICY, deepMerge, validatePolicy, validateModelsConstraints, loadPolicy, resolvePolicyPath, parsePolicyText, DEFAULT_RISK_CHECKS };
