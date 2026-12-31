'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseYaml } = require('./yaml');
const { deepMerge } = require('./policy');

function toolRoot() { return path.resolve(__dirname, '..', '..'); }

function walkFiles(dir) {
  const out = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  })(dir);
  return out;
}

function hashDir(dir) {
  const h = crypto.createHash('sha256');
  for (const f of walkFiles(dir)) {
    const rel = path.relative(dir, f).replace(/\\/g, '/');
    h.update(rel + '\0');
    h.update(fs.readFileSync(f));
    h.update('\0');
  }
  return h.digest('hex');
}

function resolvePackDir(policy, repoRoot) {
  const spec = policy && policy.pack;
  if (!spec) return null;
  const id = typeof spec === 'string' ? spec : spec.id;
  if (!id) return null;
  const cands = [path.join(repoRoot, 'packs', id), path.join(toolRoot(), 'packs', id)];
  for (const d of cands) if (fs.existsSync(path.join(d, 'pack.yml'))) return d;
  return null;
}

function existsRef(dir, ref) {
  const rel = String(ref).split('#')[0];
  if (!rel) return true;
  if (rel.includes('*')) {
    const d = path.join(dir, path.dirname(rel));
    if (!fs.existsSync(d)) return false;
    const re = new RegExp('^' + rel.split('*').map(s => s.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    return fs.readdirSync(d).some(n => re.test(path.posix.join(path.dirname(rel), n)));
  }
  return fs.existsSync(path.join(dir, rel));
}

function validatePack(dir) {
  const errors = [];
  const packFile = path.join(dir, 'pack.yml');
  if (!fs.existsSync(packFile)) return { ok: false, errors: ['缺少 pack.yml'], pack: null, sha256: null };
  let pack;
  try { pack = parseYaml(fs.readFileSync(packFile, 'utf8')); }
  catch (e) { return { ok: false, errors: ['pack.yml 解析失败: ' + e.message], pack: null, sha256: null }; }
  if (!pack || typeof pack !== 'object') return { ok: false, errors: ['pack.yml 不是对象'], pack: null, sha256: null };
  if (!pack.id) errors.push('缺少 id');
  if (!pack.version) errors.push('缺少 version');
  if (pack.bug_classes != null && !Array.isArray(pack.bug_classes)) errors.push('bug_classes 必须是数组');
  if (Array.isArray(pack.bug_classes)) {
    for (const b of pack.bug_classes) {
      if (!b || !b.id) { errors.push('bug_classes 存在缺少 id 的项'); continue; }
      for (const chk of (b.checks || [])) {
        if (typeof chk === 'string' && !chk.startsWith('human:') && !existsRef(dir, chk)) {
          errors.push('bug_class ' + b.id + ' 引用的文件不存在: ' + chk);
        }
      }
    }
  }
  if (pack.prompts) {
    for (const k of ['audit', 'fix']) {
      if (pack.prompts[k] && !existsRef(dir, pack.prompts[k])) errors.push('prompts.' + k + ' 文件不存在: ' + pack.prompts[k]);
    }
  }
  if (pack.human_checklist && !existsRef(dir, pack.human_checklist)) errors.push('human_checklist 文件不存在: ' + pack.human_checklist);
  if (pack.forbidden_paths != null && !Array.isArray(pack.forbidden_paths)) errors.push('forbidden_paths 必须是数组');
  if (pack.anti_patterns != null && !Array.isArray(pack.anti_patterns)) errors.push('anti_patterns 必须是数组');
  if (pack.rules != null) {
    const rules = Array.isArray(pack.rules) ? pack.rules : [pack.rules];
    for (const r of rules) if (typeof r === 'string' && !existsRef(dir, r)) errors.push('规则文件不存在: ' + r);
  }
  return { ok: errors.length === 0, errors, pack, sha256: errors.length ? null : hashDir(dir) };
}

function loadPack(dir) {
  const v = validatePack(dir);
  if (!v.ok) throw new Error('pack 校验失败: ' + v.errors.join('; '));
  return { dir, pack: v.pack, sha256: v.sha256 };
}

function mergePackIntoPolicy(policy, packInfo) {
  const p = packInfo.pack;
  const out = deepMerge(policy, {});
  const tp = p.test_policy || {};
  out.forbidden_paths = [...new Set([...(out.forbidden_paths || []), ...(p.forbidden_paths || [])])];
  out.tests = Object.assign({}, out.tests, {
    red_green_required: !!(out.tests.red_green_required || tp.red_green_required),
    forbid_skipped: out.tests.forbid_skipped !== false && tp.forbid_skipped !== false,
    detect_weakened_tests: out.tests.detect_weakened_tests !== false && tp.detect_weakened_tests !== false,
    forbid_modify_existing_tests: out.tests.forbid_modify_existing_tests !== false && tp.forbid_modify_existing_tests !== false,
    forbidden_test_cmd_flags: [...new Set([...(out.tests.forbidden_test_cmd_flags || []), ...(tp.forbidden_test_cmd_flags || [])])],
  });
  out._pack = {
    id: p.id,
    version: p.version,
    sha256: packInfo.sha256,
    bug_classes: (p.bug_classes || []).map(b => (typeof b === 'string' ? b : b.id)),
    invariants: (p.security_invariants || []).map(x => (typeof x === 'string' ? x : (x.text || x.id))),
    anti_patterns: (p.anti_patterns || []).map(x => (typeof x === 'string' ? { id: x, hint: x } : x)),
    prompts: p.prompts || null,
  };
  return out;
}

module.exports = { toolRoot, hashDir, resolvePackDir, validatePack, loadPack, mergePackIntoPolicy };
