// 审计规则：敏感配置校验绕过（空白值被当安全 / privatekey 连写未识别 / 弱口令+分隔符未识别）
const fs = require('fs');
const path = require('path');
const REL = 'cfd-common/cfd-common-core/src/main/java/com/cfd/common/core/config/SensitiveConfigValidator.java';
const f = path.join(process.cwd(), REL);
const src = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
const blankTreatedSafe = /if\s*\(\s*value\s*==\s*null\s*\|\|\s*value\.isBlank\(\)\s*\)/.test(src);
const missingPrivateKey = !src.includes('"privatekey"');
const noSeparatorHandling = !/Character\.isLetterOrDigit|'[_\\-]'|'@'/.test(src);
const bad = blankTreatedSafe || missingPrivateKey || noSeparatorHandling;
const sarif = {
  version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'cfd-config-audit', rules: [{ id: 'sensitive-config-bypass' }] } },
    results: bad ? [{
      ruleId: 'sensitive-config-bypass', level: 'error',
      message: { text: 'SensitiveConfigValidator misses blank sensitive values or smashed privatekey / separator weak passwords' },
      locations: [{ physicalLocation: { artifactLocation: { uri: REL }, region: { startLine: 170 } } }],
    }] : [],
  }],
};
const out = path.join(process.cwd(), '.patchgate', 'sensitive.sarif');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(sarif));
