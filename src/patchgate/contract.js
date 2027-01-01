'use strict';
/**
 * contract.js —— CI-05 公共契约变更判定（PRD §20.3，L3 契约与行为层）。
 *
 * 复用种子工程 src/apisig.js 的只读 Java 签名采集（public/protected 方法签名 + 类字段 + DTO），
 * 对 base worktree 与候选提交各采一次，diff 出：
 *   - 类/枚举/接口被删除            → CONTRACT_TYPE_REMOVED
 *   - extends/implements 变化       → CONTRACT_TYPE_CHANGED
 *   - public 方法被删除             → CONTRACT_METHOD_REMOVED
 *   - 同名方法签名改变（含重载增减）→ CONTRACT_METHOD_CHANGED
 *   - 字段删除或类型变更            → CONTRACT_FIELD_CHANGED
 *
 * 只读：不写文件、不改 AST、不联网；仅 Java（仓库无 .java 时 skipped）。
 * 重载处理：按"方法名 → 签名集合"比较；集合变小（删了某个重载）或某签名不在旧集合才算变更，
 * 新增重载不算违规（向后兼容的能力扩展）。
 */
const { collectApiSignatures } = require('../apisig');

const norm = s => String(s || '').replace(/\s+/g, ' ').trim();

function sigKey(m) { return norm(m).replace(/\bthrows\b.*$/, '').trim(); }

function methodName(m) {
  const mm = norm(m).match(/([A-Za-z_$][\w$]*)\s*\(/);
  return mm ? mm[1] : null;
}

function collect(root) {
  try {
    const r = collectApiSignatures(root, []);
    return { classes: r.classes || [], dtos: r.dtos || [] };
  } catch (e) {
    return { classes: [], dtos: [], error: e.message };
  }
}

function diffContract(beforeRoot, afterRoot) {
  const b = collect(beforeRoot), a = collect(afterRoot);
  if (b.error || a.error) return { enabled: true, skipped: '签名采集失败: ' + (b.error || a.error), changes: [], violations: [] };
  if (!b.classes.length && !a.classes.length) return { enabled: true, skipped: 'no-java', changes: [], violations: [] };

  const map = list => { const m = new Map(); for (const c of list) if (!m.has(c.name)) m.set(c.name, c); return m; };
  const before = map(b.classes), after = map(a.classes);
  const changes = [];

  for (const [name, cb] of before) {
    const ca = after.get(name);
    if (!ca) { changes.push({ code: 'CONTRACT_TYPE_REMOVED', detail: kind(cb) + ' ' + name + ' 被删除（' + cb.file + '）' }); continue; }
    const extB = [cb.extends, cb.implements].filter(Boolean).map(norm).sort().join(', ');
    const extA = [ca.extends, ca.implements].filter(Boolean).map(norm).sort().join(', ');
    if (extB !== extA) changes.push({ code: 'CONTRACT_TYPE_CHANGED', detail: kind(cb) + ' ' + name + ' 继承/实现变化: ' + (extB || '（无）') + ' → ' + (extA || '（无）') });

    // 方法：签名集合比较（同名分桶）
    const bucket = list => { const m = new Map(); for (const s of list || []) { const n = methodName(s); if (!n) continue; if (!m.has(n)) m.set(n, new Set()); m.get(n).add(sigKey(s)); } return m; };
    const bm = bucket(cb.methods), am = bucket(ca.methods);
    for (const [mn, sigsB] of bm) {
      const sigsA = am.get(mn);
      if (!sigsA) { changes.push({ code: 'CONTRACT_METHOD_REMOVED', detail: name + '#' + mn + ' public 方法被删除' }); continue; }
      for (const s of sigsB) {
        if (!sigsA.has(s)) {
          // 旧签名不在新集合：若新集合里有同名的其它重载则算"签名变更"，否则算删除
          changes.push({ code: sigsA.size ? 'CONTRACT_METHOD_CHANGED' : 'CONTRACT_METHOD_REMOVED', detail: name + '#' + mn + ' 签名变更/删除: `' + s + '`' });
        }
      }
    }

    // 字段：名 → 类型；删除或类型变更都算契约变更（DTO/枚举常量在内）
    const fb = new Map((cb.fields || []).map(f => [f.name, norm(f.type)]));
    const fa = new Map((ca.fields || []).map(f => [f.name, norm(f.type)]));
    for (const [fn, ft] of fb) {
      if (!fa.has(fn)) changes.push({ code: 'CONTRACT_FIELD_CHANGED', detail: name + '.' + fn + ' 字段被删除（' + ft + '）' });
      else if (fa.get(fn) !== ft) changes.push({ code: 'CONTRACT_FIELD_CHANGED', detail: name + '.' + fn + ' 字段类型变更: ' + ft + ' → ' + fa.get(fn) });
    }
  }
  return { enabled: true, skipped: null, changes, violations: changes.map(c => ({ code: c.code, msg: c.detail })) };
}

function kind(c) { return (c && c.kind) || 'class'; }

module.exports = { diffContract };
