// 审计规则：UserContextContext.capture(tenantId) 只在 ctx==null 时绑定，
// 线程复用导致旧租户上下文覆盖显式 tenantId → 跨租户数据泄漏（D/P0）。
const fs = require('fs');
const path = require('path');
const REL = 'cfd-common/cfd-common-core/src/main/java/com/cfd/common/core/context/UserContextContext.java';
const f = path.join(process.cwd(), REL);
const src = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
const vulnerable = /if\s*\(\s*ctx\s*==\s*null\s*&&\s*tenantId\s*!=\s*null\s*&&\s*tenantId\s*>\s*0\s*\)/.test(src);
const sarif = {
  version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'cfd-tenant-audit', rules: [{ id: 'tenant-leak', shortDescription: { text: 'stale tenant context overrides explicit tenantId' } }] } },
    results: vulnerable ? [{
      ruleId: 'tenant-leak', level: 'error',
      message: { text: 'UserContextContext.capture ignores explicit tenantId when a stale context is bound on a reused thread' },
      locations: [{ physicalLocation: {
        artifactLocation: { uri: REL },
        region: { startLine: 43 },
      } }],
    }] : [],
  }],
};
const out = path.join(process.cwd(), '.patchgate', 'tenant.sarif');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(sarif));
