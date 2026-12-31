'use strict';
/**
 * report.js —— 报告器。两态：人读 markdown（首屏8项）与 --json（默认不带 evidence）。
 * 诚实三原则：
 *  1) 首屏第一行必须出现 PARTIAL / DEGRADED / NOT_SCANNED（若存在），--quiet 压不掉；
 *  2) verdict 原样回显，不把 PARTIAL 说成 PASS；
 *  3) --json 默认剥掉 evidence（防报告变源码副本），要带必须 --with-evidence。
 */
const fs = require('fs');
const path = require('path');

function verdictBanner(r) {
  const bad = [];
  for (const [k, v] of Object.entries(r.coverage)) if (v !== 'OK') bad.push(k + '=' + v);
  if (r.verdict === 'BLOCK') return '🔴 VERDICT: BLOCK —— ' + r.blockingCount + ' 条阻断项，CI 应 exit 1';
  if (bad.length) return '🟡 VERDICT: PARTIAL —— 无阻断，但覆盖不完整：' + bad.join(', ') + '（recall 不全，别当全绿）';
  return '🟢 VERDICT: PASS —— 全维度覆盖且无阻断';
}

function toMarkdown(r, meta) {
  meta = meta || {};
  const L = [];
  L.push('# galamoth 分诊报告 — ' + (meta.repo || r.scanRoot || '(未指定仓库)'));
  L.push('_' + new Date().toISOString() + ' · galamoth v' + require('../package.json').version + ' · 只读分诊，不修代码_\n');
  // 首屏 8 项
  L.push('## 首屏（8 项，先看这里）');
  L.push('| # | 项 | 值 |'); L.push('|---|---|---|');
  L.push('| 1 | verdict | **' + r.verdict + '** |');
  L.push('| 2 | 退出码 | ' + r.exitCode + ' |');
  L.push('| 3 | 覆盖 | ' + Object.entries(r.coverage).map(([k, v]) => k + ':' + v).join('  ') + ' |');
  L.push('| 4 | 扫描文件 | ' + r.stats.scanned + '（跟踪 ' + r.stats.tracked + '） |');
  L.push('| 5 | 符号链接跳过 | ' + r.stats.symlinksSkipped + ' |');
  L.push('| 6 | 二进制跳过 | ' + r.stats.binariesSkipped + ' |');
  L.push('| 7 | finding 总数 | ' + r.findings.length + ' |');
  L.push('| 8 | CVE 表日期 | ' + (r.snapshotDate || '?') + (r.cveStale ? ' ⚠️已过90天→降级WARN' : '（新鲜）') + ' |');
  L.push('\n> ' + verdictBanner(r) + '\n');

  if (r.cveStale) L.push('> ⚠️ CVE 静态表已超过 90 天未更新，CVE 类发现已降为 WARN，不阻断。v0.2 接 Trivy 后恢复。\n');

  // 分类计数
  L.push('## 归宿分布'); L.push('| 归宿 | 数量 |'); L.push('|---|---|');
  for (const [k, v] of Object.entries(r.counts).sort((a, b) => b[1] - a[1])) L.push('| ' + k + ' | ' + v + ' |');
  L.push('');

  // 阻断项优先
  const blocking = r.findings.filter(f => f.blocking);
  const warns = r.findings.filter(f => !f.blocking && f.warnOnly);
  const rest = r.findings.filter(f => !f.blocking && !f.warnOnly);

  function tbl(title, arr) {
    if (!arr.length) return '';
    let s = '## ' + title + '（' + arr.length + '）\n';
    s += '| ruleId | 位置 | 归宿 | context | 严重度 | 证据 |\n|---|---|---|---|---|---|\n';
    for (const f of arr) s += '| ' + f.ruleId + ' | ' + f.file + (f.line ? ':' + f.line : '') + ' | ' + f.disposition + ' | ' + (f.context || '-') + ' | ' + f.severity + ' | `' + (f.evidence || '') + '` |\n';
    return s + '\n';
  }
  L.push(tbl('🔴 阻断项（BLOCK，必须处理）', blocking));
  L.push(tbl('🟠 测试上下文降权（仍 LEAK，WARN 不阻断）', warns));
  L.push(tbl('⚪ 其他发现（不阻断，v0.2 确认真红）', rest));

  L.push('---\n_诚实声明：本版不执行被扫仓库代码；verdict 中的 PARTIAL 意味着 SAST/依赖为内置正则与静态表（recall≈60%），非全量。DEFERRED 项留给 v0.2。_');
  return L.join('\n');
}

// --json：默认剥 evidence
function toJson(r, meta, withEvidence) {
  if (meta && typeof meta === 'object' && meta.withEvidence !== undefined && withEvidence === undefined) { withEvidence = meta.withEvidence; meta = {}; }
  meta = meta || {};
  const clean = f => {
    const o = { ...f };
    if (!withEvidence && o.evidence !== undefined) o.evidence = o.redacted ? o.evidence : '<omitted: --with-evidence 才输出>';
    return o;
  };
  return JSON.stringify({
    tool: 'galamoth', version: require('../package.json').version, generatedAt: new Date().toISOString(), repo: meta.repo || r.scanRoot || null,
    verdict: r.verdict, exitCode: r.exitCode, coverage: r.coverage, stats: r.stats, counts: r.counts,
    cveStale: r.cveStale, snapshotDate: r.snapshotDate,
    findings: r.findings.map(clean)
  }, null, 2);
}

function writeReport(outDir, md, jsonStr) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'galamoth-report.md'), md);
  if (jsonStr) fs.writeFileSync(path.join(outDir, 'galamoth-report.json'), jsonStr);
}

module.exports = { toMarkdown, toJson, verdictBanner, writeReport };
