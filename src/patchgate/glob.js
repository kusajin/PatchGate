'use strict';
const { minimatch } = require('../minimatch-lite');

function norm(p) { return String(p == null ? '' : p).replace(/\\/g, '/').replace(/^\.\//, ''); }
function matches(rel, glob) { return minimatch(norm(rel), norm(glob)); }
function matchesAny(rel, globs) {
  if (!Array.isArray(globs) || !globs.length) return false;
  return globs.some(g => matches(rel, g));
}
function isTestFile(rel) {
  const p = norm(rel);
  return /(^|\/)src\/test\//.test(p) || /(^|\/)test\//.test(p) ||
    /(Test|Tests|Spec)\.(java|kt|groovy|scala)$/.test(p) || /_test\.(go|py|js|ts)$/.test(p);
}
module.exports = { norm, matches, matchesAny, isTestFile };
