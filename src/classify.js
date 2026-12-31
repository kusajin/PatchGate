'use strict';
/**
 * 分类器：对一个候选命中（rule 命中某行）决定最终归宿。
 * 覆盖优先级（v0.1-r2 定死）：scenario_override（数组顺序首命中即停） > base_disposition
 * finding 级归宿顺序：rules/_meta/disposition-order.json 的 1→7，第一个命中即停。
 */
const fs = require('fs');
const path = require('path');
const minimatch = require('./minimatch-lite').minimatch;

const DISPOSITIONS = ['LEAK', 'CVE_DEPENDENCY', 'SUPPRESSED', 'STYLE', 'FIXABLE_CANDIDATE', 'NO_RED_BASELINE', 'FLAKY_BASELINE'];

function loadRules(rulesDir) {
  const out = { common: [], lang: {}, special: [], scenario: [] };
  function readJsonFile(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  // common
  for (const f of ['secret.json', 'cve.json']) {
    const p = path.join(rulesDir, 'common', f);
    if (fs.existsSync(p)) out.common.push(...(readJsonFile(p).rules || []).map(r => ({ ...r, axis: 'common' })));
  }
  // lang/java
  const javaDir = path.join(rulesDir, 'lang', 'java');
  if (fs.existsSync(javaDir)) {
    for (const f of fs.readdirSync(javaDir).filter(x => x.endsWith('.json') && x !== '_template.json')) {
      const j = readJsonFile(path.join(javaDir, f));
      (j.rules || []).forEach(r => { (r.langs || ['java']).forEach(l => { out.lang[l] = out.lang[l] || []; out.lang[l].push({ ...r, axis: 'lang' }); }); });
    }
  }
  // special
  const sp = path.join(rulesDir, 'special', 'build-plugin.json');
  if (fs.existsSync(sp)) out.special.push(...(readJsonFile(sp).rules || []).map(r => ({ ...r, axis: 'special' })));
  // scenario
  const sc = path.join(rulesDir, 'scenario', 'test-context.json');
  if (fs.existsSync(sc)) out.scenario.push(...(readJsonFile(sc).rules || []).map(r => ({ ...r, axis: 'scenario' })));
  return out;
}

// 判断文件相对路径是否匹配 glob 数组
function matchAny(rel, globs) {
  if (!globs || !globs.length) return true;
  return globs.some(g => minimatch(rel, g));
}

/**
 * 对一条 rule 在文件 relPath 上的命中，求最终 disposition + context + blocking。
 * @returns {disposition, context, severity, blocking, ruleId, via}
 */
function classifyHit(rule, relPath, suppressSet) {
  // 1) suppress 检查（rank3）
  const key = rule.id + '@' + relPath;
  if (suppressSet && suppressSet.has(key)) return { disposition: 'SUPPRESSED', context: 'suppressed', severity: rule.severity, blocking: false, ruleId: rule.id, via: 'suppress' };

  // 2) scenario_override：数组顺序首命中即停，覆盖 base
  if (rule.scenario_override && rule.scenario_override.length) {
    for (const ov of rule.scenario_override) {
      if (minimatch(relPath, ov.glob)) {
        const disp = ov.disposition || rule.base_disposition;
        const blocking = ov.downgrade_blocking_to ? (ov.downgrade_blocking_to === 'BLOCK' || ov.downgrade_blocking_to === 'exit1') : defaultBlocking(disp);
        return { disposition: disp, context: ov.context || 'override', severity: rule.severity, blocking, ruleId: rule.id, via: 'scenario_override:' + ov.glob, warnOnly: ov.downgrade_blocking_to === 'WARN' };
      }
    }
  }
  // 3) base_disposition
  return { disposition: rule.base_disposition, context: 'base', severity: rule.severity, blocking: defaultBlocking(rule.base_disposition), ruleId: rule.id, via: 'base' };
}

function defaultBlocking(disp) {
  // disposition-order.json 的 blocking 字段映射
  // W2 §12.2「没决定=阻断」：LEAK/CVE/NO_RED/FIXABLE 默认阻断；
  // 仅当 decisions.json 里有人做了 clearing 决定（ignore/误报/接受风险，未过期）才由 dispose.applyDecisions 解除
  return disp === 'LEAK' || disp === 'CVE_DEPENDENCY' || disp === 'NO_RED_BASELINE' || disp === 'FIXABLE_CANDIDATE';
}

module.exports = { loadRules, classifyHit, matchAny, defaultBlocking, DISPOSITIONS };
