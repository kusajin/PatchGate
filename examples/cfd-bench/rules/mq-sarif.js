// 审计规则：MqNaming 组合后名称越界未校验 + shadowGroup 与正式消费组可能碰撞
const fs = require('fs');
const path = require('path');
const REL = 'cfd-common/cfd-common-core/src/main/java/com/cfd/common/core/constant/MqNaming.java';
const f = path.join(process.cwd(), REL);
const src = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
const noComposedLengthGuard = !/validateComposedLength|\.length\(\)\s*>\s*MAX_NAME_LENGTH/.test(src);
const shadowCollision = /if\s*\(\s*group\.endsWith\(\s*"-shadow"\s*\)\s*\)/.test(src);
const bad = noComposedLengthGuard || shadowCollision;
const sarif = {
  version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'cfd-mq-audit', rules: [{ id: 'mq-naming-isolation' }] } },
    results: bad ? [{
      ruleId: 'mq-naming-isolation', level: 'error',
      message: { text: 'Composed MQ name length unchecked or shadow group may collide with formal group' },
      locations: [{ physicalLocation: { artifactLocation: { uri: REL }, region: { startLine: 40 } } }],
    }] : [],
  }],
};
const out = path.join(process.cwd(), '.patchgate', 'mq.sarif');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(sarif));
