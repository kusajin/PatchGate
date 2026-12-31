'use strict';
/**
 * 极简 YAML 子集解析器（零依赖）—— 支持 policy.yml / pack.yml 用到的形态：
 *  - 嵌套 map（缩进）
 *  - 列表（`- scalar` / `- key: val` + 后续键）
 *  - 标量：字符串（单/双引号）、数字、布尔、null、行内数组 [a, b]
 *  - 块标量：| 与 > / >-
 *  - 注释：行首或空白后的 #
 * 不支持锚点/别名/多文档/复杂 flow map —— 遇到不支持的语法尽量显式报错或按字符串处理。
 */

function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '\\' && q === '"') { i++; continue; }
      if (c === q) q = null;
    } else {
      if (c === '"' || c === "'") q = c;
      else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
    }
  }
  return line;
}

function isSeqItem(content) { return content === '-' || /^-\s/.test(content); }

function splitKeyVal(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '\\' && q === '"') { i++; continue; }
      if (c === q) q = null;
    } else {
      if (c === '"' || c === "'") q = c;
      else if (c === ':' && (i === s.length - 1 || /\s/.test(s[i + 1]))) {
        const key = s.slice(0, i).trim();
        const val = s.slice(i + 1).trim();
        if (!key) return null;
        return { key, val };
      }
    }
  }
  return null;
}

function splitTopLevel(s, sep) {
  const out = []; let cur = ''; let q = null; let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      cur += c;
      if (c === '\\' && q === '"') { cur += s[++i] || ''; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '[' || c === '{') { depth++; cur += c; continue; }
    if (c === ']' || c === '}') { depth--; cur += c; continue; }
    if (c === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim() !== '' || out.length) out.push(cur);
  return out;
}

function parseScalar(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (s === '') return '';
  if (s === '[]') return [];
  if (s === '{}') return {};
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',').map(x => parseScalar(x));
  }
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    try { return JSON.parse(s); } catch (e) { return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n'); }
  }
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function parseYaml(text) {
  const rawLines = String(text == null ? '' : text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let i = 0;

  function info(idx) {
    const raw = rawLines[idx];
    const m = raw.match(/^(\s*)(.*)$/);
    const indent = m[1].replace(/\t/g, '  ').length;
    return { indent, raw, content: stripComment(m[2]).trimEnd() };
  }
  function skipBlank() {
    while (i < rawLines.length) {
      const inf = info(i);
      if (inf.content.trim() === '') { i++; continue; }
      break;
    }
  }
  function cur() {
    skipBlank();
    if (i >= rawLines.length) return null;
    const inf = info(i);
    return { indent: inf.indent, content: inf.content.trim(), raw: inf.raw };
  }

  function blockScalar(keyIndent, indicator) {
    const collected = [];
    while (i < rawLines.length) {
      const raw = rawLines[i];
      if (raw.trim() === '') { collected.push(''); i++; continue; }
      const m = raw.match(/^(\s*)(.*)$/);
      const ind = m[1].replace(/\t/g, '  ').length;
      if (ind <= keyIndent) break;
      collected.push(raw);
      i++;
    }
    // 去掉尾部空行，计算最小缩进
    while (collected.length && collected[collected.length - 1] === '') collected.pop();
    let base = Infinity;
    for (const l of collected) {
      if (l.trim() === '') continue;
      const m = l.match(/^(\s*)/);
      base = Math.min(base, m[1].replace(/\t/g, '  ').length);
    }
    if (!isFinite(base)) base = 0;
    const out = collected.map(l => l.trim() === '' ? '' : l.slice(base));
    const folded = indicator.startsWith('>');
    let s = folded ? out.join(' ').replace(/ ?\n ?/g, ' ') : out.join('\n');
    if (indicator.endsWith('-')) s = s.replace(/\n+$/, '');
    return s;
  }

  function parseMapEntries(obj, indent) {
    for (;;) {
      const c = cur();
      if (!c || c.indent !== indent || isSeqItem(c.content)) break;
      const kv = splitKeyVal(c.content);
      if (!kv) throw new Error('YAML 解析失败（第 ' + (i + 1) + ' 行）：无法解析键值: ' + c.content);
      i++;
      const { key, val } = kv;
      if (val === '') {
        const next = cur();
        if (next && next.indent > indent) obj[key] = parseBlock(next.indent);
        else obj[key] = null;
      } else if (/^[|>][+-]?$/.test(val)) {
        obj[key] = blockScalar(indent, val);
      } else {
        obj[key] = parseScalar(val);
      }
    }
    return obj;
  }

  function parseSeq(indent) {
    const arr = [];
    for (;;) {
      const c = cur();
      if (!c || c.indent !== indent || !isSeqItem(c.content)) break;
      const rest = c.content.replace(/^-\s?/, '');
      i++;
      if (rest === '') {
        const next = cur();
        if (next && next.indent > indent) arr.push(parseBlock(next.indent));
        else arr.push(null);
        continue;
      }
      if (/^[|>][+-]?$/.test(rest)) {
        arr.push(blockScalar(indent, rest));
        continue;
      }
      const kv = splitKeyVal(rest);
      if (kv) {
        const obj = {};
        const { key, val } = kv;
        if (val === '') {
          const next = cur();
          if (next && next.indent > indent) obj[key] = parseBlock(next.indent);
          else obj[key] = null;
        } else if (/^[|>][+-]?$/.test(val)) {
          obj[key] = blockScalar(indent, val);
        } else {
          obj[key] = parseScalar(val);
        }
        const next = cur();
        if (next && next.indent > indent && !isSeqItem(next.content)) {
          parseMapEntries(obj, next.indent);
        }
        arr.push(obj);
      } else {
        arr.push(parseScalar(rest));
      }
    }
    return arr;
  }

  function parseBlock(indent) {
    const c = cur();
    if (!c) return null;
    if (isSeqItem(c.content)) return parseSeq(indent);
    return parseMapEntries({}, indent);
  }

  const first = cur();
  if (!first) return null;
  const result = parseBlock(first.indent);
  skipBlank();
  if (i < rawLines.length) {
    // 剩余无法归入的内容：显式报错，避免静默丢配置
    throw new Error('YAML 解析失败（第 ' + (i + 1) + ' 行）：缩进/结构不符合预期: ' + rawLines[i].trim());
  }
  return result;
}

module.exports = { parseYaml, parseScalar, stripComment };
