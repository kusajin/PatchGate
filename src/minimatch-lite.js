'use strict';
// 极简 glob：.* = 跨目录，* = 不跨 /
function globToRe(g) {
  let i = 0, out = '';
  while (i < g.length) {
    const c = g[i];
    if (c === '*') {
      // `.*` 语义：跨任意层目录。
      //  - `(?:.*/)?`（后跟斜杠）→ `(?:.*/)?`：**可选**的前导目录，使 `(?:.*/)?*`、`(?:.*/)?*.java`
      //    既能匹配 src/main/x.java 也能匹配根目录的 x.java（BUG-B 根因修复）。
      //  - 裸 `.*`（串尾或未被 `/` 跟随）→ `.*`（匹配任意，含斜杠）。
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') { i += 3; out += '(?:.*/)?'; continue; }
        i += 2; out += '.*'; continue;
      }
      out += '[^/]*'; i++; continue;
    }
    if (c === '?') { out += '[^/]'; i++; continue; }
    if ('.+^${}()|[]\\'.includes(c)) out += '\\';
    out += c; i++;
  }
  return '^' + out + '$';
}
const cache = new Map();
function minimatch(name, glob) {
  if (!cache.has(glob)) cache.set(glob, new RegExp(globToRe(glob)));
  return cache.get(glob).test(name.replace(/^\.\//, ''));
}
module.exports = { minimatch, globToRe };
