'use strict';
// 轻量变异测试反假测试（PRD §26.1）：仅对补丁新增的非测试代码行做语义变异，
// 在隔离 worktree 内逐个运行已选测试命令，要求测试能「杀死」变异体（失败），
// 输出 test effectiveness score。避免修改测试本身凑绿。
const fs = require('fs');
const path = require('path');
const { isTestFile } = require('./glob');
const { runTests } = require('./tester');

const SOURCE_EXT = /\.(java|js|jsx|ts|tsx|py|go|c|cc|cpp|h|cs|kt|scala|rb|php)$/i;
const MUTATION_OPS = ['AND_OR', 'EQ_NE', 'RELATIONAL', 'BOOL_LITERAL', 'ARITHMETIC', 'NUMERIC_CONSTANT'];

// 将一行拆成 [code, stringLiteral, code, ...]，避免改动字符串/注释内容。
function splitStrings(line) {
  const parts = [];
  let buf = '', i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      if (buf) { parts.push({ str: false, text: buf }); buf = ''; }
      const q = ch; let seg = ch; i++;
      while (i < line.length) {
        const c = line[i];
        seg += c; i++;
        if (c === '\\' && i < line.length) { seg += line[i]; i++; continue; }
        if (c === q) break;
      }
      parts.push({ str: true, text: seg });
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') {
      if (buf) { parts.push({ str: false, text: buf }); buf = ''; }
      parts.push({ str: true, text: line.slice(i) });
      break;
    }
    buf += ch; i++;
  }
  if (buf) parts.push({ str: false, text: buf });
  return parts;
}

function mutateCodeSegment(seg, op) {
  if (op === 'AND_OR') {
    if (/\s&&\s/.test(seg)) return seg.replace(/\s&&\s/, ' || ');
    if (/\s\|\|\s/.test(seg)) return seg.replace(/\s\|\|\s/, ' && ');
    return null;
  }
  if (op === 'EQ_NE') {
    if (/(?<![=!])==(?!=)/.test(seg)) return seg.replace(/(?<![=!])==(?!=)/, '!=');
    if (/!=(?!=)/.test(seg)) return seg.replace(/!=(?!=)/, '==');
    return null;
  }
  if (op === 'RELATIONAL') {
    if (!/\b(if|while|for)\b|\s\?\s/.test(seg)) return null;
    if (/(?<![<>=!])<(?![<=])/.test(seg)) return seg.replace(/(?<![<>=!])<(?![<=])/, '>=');
    if (/(?<![<>=!])>(?![<=])/.test(seg)) return seg.replace(/(?<![<>=!])>(?![<=])/, '<=');
    if (/(?<![<>=!])<=(?!=)/.test(seg)) return seg.replace(/(?<![<>=!])<=(?!=)/, '<');
    if (/(?<![<>=!])>=(?!=)/.test(seg)) return seg.replace(/(?<![<>=!])>=(?!=)/, '>');
    return null;
  }
  if (op === 'BOOL_LITERAL') {
    if (/\btrue\b/.test(seg)) return seg.replace(/\btrue\b/, 'false');
    if (/\bfalse\b/.test(seg)) return seg.replace(/\bfalse\b/, 'true');
    return null;
  }
  if (op === 'ARITHMETIC') {
    if (/\s\+\s/.test(seg)) return seg.replace(/\s\+\s/, ' - ');
    if (/\s-\s/.test(seg)) return seg.replace(/\s-\s/, ' + ');
    if (/\s\*\s/.test(seg)) return seg.replace(/\s\*\s/, ' / ');
    return null;
  }
  if (op === 'NUMERIC_CONSTANT') {
    if (/(?<![\w.])\b0\b(?![\w.])/.test(seg)) return seg.replace(/(?<![\w.])\b0\b(?![\w.])/, '1');
    if (/(?<![\w.])\b1\b(?![\w.])/.test(seg)) return seg.replace(/(?<![\w.])\b1\b(?![\w.])/, '0');
    return null;
  }
  return null;
}

function mutateLine(line, op) {
  const parts = splitStrings(line);
  for (let idx = 0; idx < parts.length; idx++) {
    if (parts[idx].str) continue;
    const next = mutateCodeSegment(parts[idx].text, op);
    if (next != null && next !== parts[idx].text) {
      const out = parts.map((p, i) => (i === idx ? next : p.text)).join('');
      if (out !== line) return out;
    }
  }
  return null;
}

// 解析 unified diff 的新增行及其在新文件中的行号（相对 effRoot 的路径）。
function parseAddedLines(diffText) {
  const lines = String(diffText || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let file = null, newLine = 0, skipFile = false;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) { file = null; skipFile = false; continue; }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim().replace(/^b\//, '').replace(/^"|"$/g, '');
      if (p === '/dev/null') { skipFile = true; file = null; }
      else { file = p; skipFile = false; }
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { newLine = Number(hunk[1]); continue; }
    if (!file || skipFile) continue;
    if (line.startsWith('+')) {
      out.push({ file, line: newLine, text: line.slice(1) });
      newLine++;
    } else if (line.startsWith(' ')) {
      newLine++;
    } else if (line.startsWith('-')) {
      // 删除行不推进新文件行号
    }
  }
  return out;
}

function generateMutants(diffText, effRoot, opts = {}) {
  const maxMutants = opts.maxMutants > 0 ? Number(opts.maxMutants) : 8;
  const subdir = opts.subdir ? String(opts.subdir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
  const candidates = parseAddedLines(diffText);
  const mutants = [];
  for (const c of candidates) {
    if (mutants.length >= maxMutants) break;
    const rel = subdir && c.file.startsWith(subdir + '/') ? c.file.slice(subdir.length + 1) : c.file;
    if (isTestFile(rel) || !SOURCE_EXT.test(rel)) continue;
    const raw = c.text.trim();
    if (!raw || raw.startsWith('//') || raw.startsWith('/*') || raw.startsWith('*') ||
        raw.startsWith('import ') || raw.startsWith('package ') || raw.startsWith('#')) continue;
    const full = path.join(effRoot, rel);
    if (!fs.existsSync(full)) continue;
    let lines;
    try { lines = fs.readFileSync(full, 'utf8').split(/\r?\n/); } catch (e) { continue; }
    const idx = c.line - 1;
    if (idx < 0 || idx >= lines.length || lines[idx] !== c.text) continue;
    for (const op of MUTATION_OPS) {
      const mutated = mutateLine(c.text, op);
      if (mutated != null) {
        mutants.push({ file: rel, line: c.line, op, original: c.text, mutated });
        break;
      }
    }
  }
  return mutants;
}

function runMutationTesting(opts = {}) {
  const cfg = opts.policy && opts.policy.tests && opts.policy.tests.mutation ? opts.policy.tests.mutation : {};
  if (!cfg.enabled) return { enabled: false, status: 'DISABLED', total: 0, killed: 0, survived: 0, errors: 0, score: null };
  const effRoot = opts.effRoot;
  const cmds = (opts.testCommands || []).slice();
  const maxMutants = cfg.max_mutants > 0 ? Number(cfg.max_mutants) : 8;
  const minScore = cfg.min_score == null ? 60 : Number(cfg.min_score);
  const mode = cfg.mode === 'advisory' ? 'advisory' : 'enforce';
  const timeoutMs = Math.max(1000, Number(cfg.timeout_min || Math.min(opts.testTimeoutMin || 15, 3)) * 60000);
  const mutants = generateMutants(opts.diffText, effRoot, { maxMutants, subdir: opts.subdir });
  if (!mutants.length || !cmds.length) {
    return { enabled: true, status: 'NO_MUTANTS', total: 0, killed: 0, survived: 0, errors: 0, score: null, min_score: minScore, mode, mutants: [] };
  }
  const results = [];
  let killed = 0, survived = 0, errors = 0;
  for (const m of mutants) {
    const full = path.join(effRoot, m.file);
    const content = fs.readFileSync(full, 'utf8');
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    const lines = content.split(/\r?\n/);
    lines[m.line - 1] = m.mutated;
    let status = 'killed', detail = null;
    try {
      fs.writeFileSync(full, lines.join(eol), 'utf8');
      let envErr = null, killedBy = null;
      for (const cmd of cmds) {
        const tr = runTests(cmd, effRoot, timeoutMs);
        if (tr.verdict === 'ENV_UNAVAILABLE') { envErr = tr.detail || '测试环境不可用'; break; }
        if (tr.verdict === 'FAIL') { killedBy = cmd; break; }
      }
      if (envErr) { status = 'error'; detail = envErr; errors++; }
      else if (killedBy) { status = 'killed'; killed++; }
      else { status = 'survived'; survived++; }
    } finally {
      fs.writeFileSync(full, content, 'utf8');
    }
    results.push({ file: m.file, line: m.line, op: m.op, status, detail });
  }
  const viable = killed + survived;
  const score = viable > 0 ? Math.round((killed / viable) * 100) : null;
  const passed = score == null ? true : score >= minScore;
  return {
    enabled: true, status: score == null ? 'NO_VIABLE_MUTANTS' : (passed ? 'PASS' : 'LOW_EFFECTIVENESS'),
    total: mutants.length, killed, survived, errors, score, min_score: minScore, mode, mutants: results,
  };
}

module.exports = { generateMutants, mutateLine, parseAddedLines, runMutationTesting, MUTATION_OPS };
