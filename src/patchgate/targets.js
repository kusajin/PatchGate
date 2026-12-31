'use strict';
const fs = require('fs');
const path = require('path');

function normUri(u) {
  let s = String(u == null ? '' : u).trim();
  if (s.startsWith('file://')) {
    s = s.slice('file://'.length);
    try { s = decodeURIComponent(s); } catch (e) { /* keep */ }
    s = s.replace(/^\/+([A-Za-z]:)/, '$1');
  }
  s = s.replace(/\\/g, '/').replace(/^\.\//, '');
  return s;
}

function parseTargetsFromSarif(sarif) {
  const out = [];
  for (const run of (sarif && sarif.runs) || []) {
    const rules = (run.tool && run.tool.driver && run.tool.driver.rules) || [];
    for (const r of run.results || []) {
      let ruleId = r.ruleId;
      if (!ruleId && Number.isInteger(r.ruleIndex) && rules[r.ruleIndex]) ruleId = rules[r.ruleIndex].id;
      const loc = r.locations && r.locations[0] && r.locations[0].physicalLocation;
      const uri = loc && loc.artifactLocation && loc.artifactLocation.uri;
      if (!ruleId || !uri) continue;
      const file = normUri(uri);
      out.push({ id: ruleId + '@' + file, ruleId, file });
    }
  }
  return out;
}

function pushObj(out, obj) {
  if (typeof obj === 'string') {
    const i = obj.indexOf('@');
    if (i > 0) out.push({ id: obj, ruleId: obj.slice(0, i), file: normUri(obj.slice(i + 1)) });
    return;
  }
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj.items)) { obj.items.forEach(it => pushObj(out, it)); return; }
  if (Array.isArray(obj.targets)) { obj.targets.forEach(t => pushObj(out, t)); return; }
  const ruleId = obj.ruleId || obj.rule || obj.id;
  const file = obj.file || obj.path;
  if (ruleId && file && String(ruleId).includes('@')) { out.push({ id: String(ruleId), ruleId: String(ruleId).split('@')[0], file: normUri(file) }); return; }
  if (ruleId && file) out.push({ id: ruleId + '@' + normUri(file), ruleId: String(ruleId), file: normUri(file) });
}

function parseTargetsFromManifest(manifest) {
  const out = [];
  if (Array.isArray(manifest)) { manifest.forEach(x => pushObj(out, x)); return dedupe(out); }
  if (manifest && Array.isArray(manifest.targets)) { manifest.targets.forEach(x => pushObj(out, x)); return dedupe(out); }
  if (manifest && Array.isArray(manifest.bundles)) {
    for (const b of manifest.bundles) {
      if (Array.isArray(b.items) && b.items.length) b.items.forEach(it => pushObj(out, it));
      else if (b.rule && Array.isArray(b.files)) {
        b.files.forEach((f, i) => {
          const line = Array.isArray(b.lines) ? b.lines[i] : null;
          out.push({ id: b.rule + '@' + normUri(f), ruleId: b.rule, file: normUri(f), line });
        });
      } else if (b.ruleId && b.file) pushObj(out, b);
    }
  }
  return dedupe(out);
}

function parseTargetsArg(s) {
  const out = [];
  for (const part of String(s || '').split(',')) {
    const t = part.trim();
    if (!t) continue;
    const i = t.indexOf('@');
    if (i <= 0) throw new Error('target 格式应为 ruleId@file: ' + t);
    out.push({ id: t, ruleId: t.slice(0, i), file: normUri(t.slice(i + 1)) });
  }
  return dedupe(out);
}

function loadTargetsFromFile(file) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (j && Array.isArray(j.runs)) return parseTargetsFromSarif(j);
  return parseTargetsFromManifest(j);
}

function dedupe(list) {
  const seen = new Set(); const out = [];
  for (const t of list || []) {
    if (!t || !t.ruleId || !t.file) continue;
    const id = t.ruleId + '@' + t.file;
    if (seen.has(id)) continue;
    seen.add(id);
    const item = { id, ruleId: t.ruleId, file: normUri(t.file) };
    if (t.line) item.line = t.line;
    out.push(item);
  }
  return out;
}

function fileMatches(findingFile, targetFile) {
  const f = normUri(findingFile);
  const t = normUri(targetFile);
  if (!t) return true;
  return f === t || path.posix.basename(f) === t || f.endsWith('/' + t);
}

function matchTarget(target, finding) {
  return finding && finding.ruleId === target.ruleId && fileMatches(finding.file, target.file);
}

module.exports = { normUri, parseTargetsFromSarif, parseTargetsFromManifest, parseTargetsArg, loadTargetsFromFile, dedupe, matchTarget, fileMatches };
