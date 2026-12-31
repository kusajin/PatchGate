'use strict';
// 动态选测：按补丁变更文件选择要运行的测试命令。
// 两种模式：
//   mapping — 显式 glob -> 测试命令映射（多模块 Maven/Gradle 精确控制，最可靠）
//   auto    — 按 module_marker（默认 pom.xml）定位模块 + 推断对应测试类，套用 cmd_template
// 安全不变量：任何变更文件未被规则覆盖、模板渲染 token 含 shell 元字符、命令数超上限，
// 一律产出 violation 由 gate fail-closed，绝不静默退化为「少跑测试」或「全量跳过」。
const fs = require('fs');
const path = require('path');
const { norm, matches, matchesAny, isTestFile } = require('./glob');

const ALLOWED_PLACEHOLDERS = ['{module}', '{module_dir}', '{tests}', '{file}'];
const DEFAULT_MARKER = 'pom.xml';
const DEFAULT_MAX_CMDS = 16;
// 只允许路径安全字符与 glob 通配符；空格/引号/分号/$/反引号等 shell 元字符一律拒绝
const SAFE_TOKEN_RE = /^[A-Za-z0-9_./\-*?]+$/;

function safeToken(s) {
  const v = String(s == null ? '' : s);
  return v.length > 0 && SAFE_TOKEN_RE.test(v) && !v.includes('..') && !v.includes('//');
}

function validateSelection(sel) {
  const errors = [];
  if (sel == null) return errors;
  if (!sel || typeof sel !== 'object' || Array.isArray(sel)) return ['tests.selection 必须是对象'];
  if (sel.mode != null && !['static', 'mapping', 'auto'].includes(sel.mode)) {
    errors.push('tests.selection.mode 必须是 static/mapping/auto');
  }
  if (sel.rules != null) {
    if (!Array.isArray(sel.rules) || !sel.rules.length) errors.push('tests.selection.rules 必须是非空数组');
    else sel.rules.forEach((r, i) => {
      if (!r || typeof r !== 'object' || Array.isArray(r)) { errors.push('tests.selection.rules[' + i + '] 必须是对象'); return; }
      const when = r.when == null ? [] : (Array.isArray(r.when) ? r.when : [r.when]);
      if (!when.length || when.some(w => typeof w !== 'string' || !w.trim())) errors.push('tests.selection.rules[' + i + '].when 必须是非空 glob 字符串或数组');
      if (typeof r.cmd !== 'string' || !r.cmd.trim()) errors.push('tests.selection.rules[' + i + '].cmd 必填非空字符串');
    });
  }
  if (sel.cmd_template != null) {
    if (typeof sel.cmd_template !== 'string' || !sel.cmd_template.trim()) errors.push('tests.selection.cmd_template 必须是非空字符串');
    else {
      const known = new Set(ALLOWED_PLACEHOLDERS);
      const unknown = (sel.cmd_template.match(/\{[^}]+\}/g) || []).filter(p => !known.has(p));
      if (unknown.length) errors.push('tests.selection.cmd_template 含未知占位符: ' + unknown.join(', '));
    }
  }
  if (sel.module_marker != null && (typeof sel.module_marker !== 'string' || !safeToken(sel.module_marker))) {
    errors.push('tests.selection.module_marker 必须是不含 .. 与 shell 元字符的相对路径');
  }
  if (sel.fallback_cmd != null && typeof sel.fallback_cmd !== 'string') errors.push('tests.selection.fallback_cmd 必须是字符串');
  if (sel.max_cmds != null && !(Number.isInteger(sel.max_cmds) && sel.max_cmds > 0)) errors.push('tests.selection.max_cmds 必须是正整数');
  if (sel.mode === 'mapping' && (!Array.isArray(sel.rules) || !sel.rules.length)) errors.push('tests.selection.mode=mapping 必须提供非空 rules');
  if (sel.mode === 'auto' && !(typeof sel.cmd_template === 'string' && sel.cmd_template.trim())) errors.push('tests.selection.mode=auto 必须提供 cmd_template');
  return errors;
}

function renderTemplate(tpl, vars) {
  return String(tpl).replace(/\{(module|module_dir|tests|file)\}/g, (_, k) => vars[k] == null ? '' : vars[k]);
}

// 从变更文件向上查找最近的模块标记（如 pom.xml），返回模块根相对 effRoot 的 posix 路径
function findModuleRoot(effRoot, relFile, marker) {
  const abs = path.resolve(effRoot, relFile);
  let dir = path.dirname(abs);
  const root = path.resolve(effRoot);
  while (dir === root || dir.startsWith(root + path.sep)) {
    if (fs.existsSync(path.join(dir, marker))) return norm(path.relative(root, dir)) || '.';
    if (dir === root) break;
    dir = path.dirname(dir);
  }
  return null;
}

// 推断与变更源码对应的测试类名；无法确定时返回 '*'（模块全测，避免猜测导致漏测）
function inferTestClass(effRoot, relFile, relModule) {
  const f = norm(relFile);
  const base = path.posix.basename(f).replace(/\.[^.]+$/, '');
  if (/(^|\/)src\/test\//.test(f)) return base;
  const m = f.match(/^(.*?\/)?src\/main\/([^/]+)\/(.*)\/[^/]+$/);
  if (!m) return '*';
  const prefix = m[1] || '', lang = m[2], pkg = m[3];
  const candidates = [base + 'Test', base + 'Tests', base + 'Spec'];
  for (const c of candidates) {
    const p = path.posix.join(prefix, 'src', 'test', lang, pkg, c + '.java');
    if (fs.existsSync(path.join(effRoot, p))) return c;
  }
  return '*';
}

function selectTests(changedFiles, policy, effRoot) {
  const sel = (policy.tests && policy.tests.selection) || { mode: 'static' };
  const mode = sel.mode || 'static';
  const files = [...new Set((changedFiles || []).map(norm))];
  const maxCmds = Number(sel.max_cmds || DEFAULT_MAX_CMDS);
  const byCmd = new Map();
  const uncovered = [];
  const violations = [];
  const add = (cmd, file, rule) => {
    const c = String(cmd || '').trim();
    if (!c) { if (!uncovered.includes(file)) uncovered.push(file); return; }
    if (!byCmd.has(c)) byCmd.set(c, { cmd: c, files: [], rule });
    const entry = byCmd.get(c);
    if (!entry.files.includes(file)) entry.files.push(file);
  };

  if (mode === 'static') {
    const cmd = policy.tests && policy.tests.cmd;
    if (cmd) for (const f of files) add(cmd, f, 'static');
    else violations.push({ code: 'TEST_SELECTION_EMPTY', msg: '测试选择未产出任何命令（tests.cmd 缺失）' });
  } else if (mode === 'mapping') {
    const rules = sel.rules || [];
    for (const f of files) {
      let hit = false;
      for (let i = 0; i < rules.length; i++) {
        const when = Array.isArray(rules[i].when) ? rules[i].when : [rules[i].when];
        if (matchesAny(f, when)) { add(rules[i].cmd, f, 'rule#' + i); hit = true; }
      }
      if (!hit) uncovered.push(f);
    }
    if (uncovered.length) violations.push({
      code: 'TEST_SELECTION_UNCOVERED',
      msg: '动态选测未覆盖变更文件（拒绝少跑测试）: ' + uncovered.join(', '),
    });
  } else if (mode === 'auto') {
    const marker = sel.module_marker || DEFAULT_MARKER;
    for (const f of files) {
      if (!safeToken(f)) { uncovered.push(f); continue; }
      const relModule = findModuleRoot(effRoot, f, marker);
      // 无模块标记，或文件属于聚合根模块本身（"." 是 pom 打包聚合模块、无独立可测源码）→ fallback 或 fail-closed
      if (!relModule || relModule === '.') {
        if (sel.fallback_cmd) add(sel.fallback_cmd, f, 'fallback');
        else uncovered.push(f);
        continue;
      }
      if (!safeToken(relModule)) { uncovered.push(f); continue; }
      const vars = {
        module: relModule === '.' ? '' : relModule,
        module_dir: relModule === '.' ? '' : relModule,
        tests: inferTestClass(effRoot, f, relModule),
        file: f,
      };
      add(renderTemplate(sel.cmd_template, vars), f, 'auto:' + relModule);
    }
    if (uncovered.length) violations.push({
      code: 'TEST_SELECTION_UNCOVERED',
      msg: '动态选测未覆盖变更文件（无模块标记且无 fallback_cmd，或路径不合法）: ' + uncovered.join(', '),
    });
  } else {
    violations.push({ code: 'TEST_SELECTION_INVALID', msg: '未知动态选测模式: ' + mode });
  }

  const commands = [...byCmd.values()];
  if (!commands.length && !violations.length) {
    violations.push({ code: 'TEST_SELECTION_EMPTY', msg: '动态选测未产出任何测试命令' });
  }
  if (commands.length > maxCmds) {
    violations.push({ code: 'TEST_SELECTION_TOO_MANY', msg: '动态选测命令数 ' + commands.length + ' > 上限 ' + maxCmds });
  }
  return {
    mode,
    commands,
    uncovered,
    violations,
    summary: {
      mode,
      command_count: commands.length,
      commands: commands.map(c => ({ cmd: c.cmd, rule: c.rule, files: c.files })),
      uncovered,
    },
  };
}

module.exports = { selectTests, validateSelection, renderTemplate, findModuleRoot, inferTestClass, safeToken, ALLOWED_PLACEHOLDERS };
