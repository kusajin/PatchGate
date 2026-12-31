'use strict';
const { isTestFile, matchesAny } = require('./glob');

function cleanPath(p) {
  let s = String(p || '').trim();
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  if (s === '/dev/null') return '/dev/null';
  s = s.replace(/^a\//, '').replace(/^b\//, '');
  return s;
}

function pathFromHeader(line) {
  const m = String(line || '').match(/^diff --git a\/(.+) b\/(.+)$/);
  return m ? m[2] : null;
}

function parseUnifiedDiff(text) {
  const lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  let cur = null;
  const ensure = () => {
    if (!cur) cur = { rawLines: [], added: [], removed: [], oldPath: null, newPath: null, status: 'M', binary: false };
  };
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (cur) sections.push(cur);
      cur = { rawLines: [line], added: [], removed: [], oldPath: null, newPath: null, status: 'M', binary: false };
      continue;
    }
    if (!cur) {
      if (line.startsWith('--- ') || line.startsWith('+++ ')) ensure();
      else continue;
    }
    cur.rawLines.push(line);
    if (line.startsWith('--- ')) {
      const p = cleanPath(line.slice(4));
      if (p === '/dev/null') { cur.oldPath = null; cur.status = 'A'; } else cur.oldPath = p;
    } else if (line.startsWith('+++ ')) {
      const p = cleanPath(line.slice(4));
      if (p === '/dev/null') { cur.newPath = null; cur.status = 'D'; } else cur.newPath = p;
    } else if (line.startsWith('new file mode')) cur.status = 'A';
    else if (line.startsWith('deleted file mode')) cur.status = 'D';
    else if (line.startsWith('rename from ')) { cur.oldPath = line.slice('rename from '.length).trim(); cur.status = 'R'; }
    else if (line.startsWith('rename to ')) { cur.newPath = line.slice('rename to '.length).trim(); cur.status = 'R'; }
    else if (line.startsWith('Binary files ') || line === 'GIT binary patch') cur.binary = true;
    else if (line.startsWith('+') && !line.startsWith('+++')) cur.added.push(line.slice(1));
    else if (line.startsWith('-') && !line.startsWith('---')) cur.removed.push(line.slice(1));
  }
  if (cur) sections.push(cur);
  return sections
    .map(s => {
      const file = s.newPath || s.oldPath || pathFromHeader(s.rawLines[0]);
      return { ...s, file, raw: s.rawLines.join('\n') + '\n' };
    })
    .filter(s => s.file);
}

function changedFiles(parsedOrText) {
  const parsed = Array.isArray(parsedOrText) ? parsedOrText : parseUnifiedDiff(parsedOrText);
  return [...new Set(parsed.map(s => s.file))];
}

function filterDiff(text, predicate) {
  const parsed = parseUnifiedDiff(text);
  return parsed.filter(s => predicate(s.file)).map(s => s.raw).join('');
}

function checkDiff(diffText, policy) {
  const parsed = parseUnifiedDiff(diffText);
  const res = {
    files: parsed.map(s => s.file),
    forbidden: [], disabledTests: [], testsDeleted: [], testsModified: [],
    assertionsWeakened: [], binaryFiles: [], violations: [],
    changedLines: 0, addedLines: 0, removedLines: 0, noiseRatio: 0, parsed,
  };
  const th = policy.thresholds || {};
  const tests = policy.tests || {};
  const assertRe = /\b(assert\w*|expect\w*|verify\w*|should\w*)\b/;
  let noise = 0, total = 0;

  for (const s of parsed) {
    const testFile = isTestFile(s.file);
    if (s.binary) res.binaryFiles.push(s.file);
    if (matchesAny(s.file, policy.forbidden_paths)) res.forbidden.push(s.file);
    if (testFile || (s.status === 'R' && isTestFile(s.oldPath))) {
      // 重命名测试文件（git diff -M 的 status=R）同样属于删除/修改已有测试，不能绕过禁令
      if (s.status === 'D' || (s.status === 'R' && isTestFile(s.oldPath) && !testFile)) res.testsDeleted.push(s.file);
      if ((s.status === 'M' || (s.status === 'R' && isTestFile(s.oldPath))) && tests.forbid_modify_existing_tests !== false) res.testsModified.push(s.file);
      for (const l of s.added) {
        if (/@(?:[A-Za-z0-9_]+\.)*(?:Disabled|Ignore)\b|assumeTrue\s*\(\s*false\s*\)|\.skip\s*\(/.test(l)) {
          res.disabledTests.push({ file: s.file, line: l.trim().slice(0, 160) });
        }
      }
      if (tests.detect_weakened_tests !== false) {
        // 注释掉断言（+// assertEquals(...)) 不得被当成"新增断言"抵消删除，否则可绕过弱化检测
        const isComment = l => /^\s*(\/\/|\/\*|\*)/.test(l);
        const rem = s.removed.filter(l => !isComment(l) && assertRe.test(l)).length;
        const add = s.added.filter(l => !isComment(l) && assertRe.test(l)).length;
        const strongRemoved = s.removed.filter(l => !isComment(l) && /\b(assertEquals|assertArrayEquals|assertSame|assertThrows|assertThat)\b/.test(l));
        const weakAdded = s.added.filter(l => !isComment(l) && /\b(assertNotNull|assertTrue\s*\(\s*true|assertFalse\s*\(\s*false)\b/.test(l));
        if (rem > add || (strongRemoved.length > 0 && weakAdded.length > 0)) {
          res.assertionsWeakened.push({ file: s.file, removed: rem, added: add, strongRemoved: strongRemoved.length, weakAdded: weakAdded.length });
        }
      }
    }
    res.addedLines += s.added.length;
    res.removedLines += s.removed.length;
    for (const l of [...s.added, ...s.removed]) {
      total++;
      const t = l.trim();
      if (!t || /^(\/\/|\/\*|\*|#|<!--)/.test(t)) noise++;
    }
  }
  res.changedLines = res.addedLines + res.removedLines;
  res.noiseRatio = total ? noise / total : 0;

  if (res.forbidden.length) res.violations.push({ code: 'FORBIDDEN_PATH', msg: '改动命中禁止路径: ' + res.forbidden.join(', ') });
  if (res.disabledTests.length) res.violations.push({ code: 'TEST_DISABLED', msg: '新增禁用/跳过测试: ' + [...new Set(res.disabledTests.map(x => x.file))].join(', ') });
  if (res.testsDeleted.length) res.violations.push({ code: 'TEST_DELETED', msg: '删除测试文件: ' + res.testsDeleted.join(', ') });
  if (res.testsModified.length) res.violations.push({ code: 'TEST_MODIFIED', msg: '修改已有测试文件: ' + res.testsModified.join(', ') });
  if (res.assertionsWeakened.length) res.violations.push({ code: 'ASSERTIONS_WEAKENED', msg: '测试断言减少/弱化: ' + res.assertionsWeakened.map(x => x.file).join(', ') });
  if (res.binaryFiles.length) res.violations.push({ code: 'BINARY_FILE', msg: '包含二进制文件: ' + res.binaryFiles.join(', ') });
  if (total > 0 && res.noiseRatio >= 1) res.violations.push({ code: 'FORMATTING_ONLY', msg: '改动全部为空白/注释，无实质变更' });

  if (Array.isArray(policy.allowed_paths) && policy.allowed_paths.length) {
    const extra = res.files.filter(f => !matchesAny(f, policy.allowed_paths));
    if (extra.length) res.violations.push({ code: 'OUT_OF_SCOPE', msg: '改动超出 allowed_paths: ' + extra.join(', ') });
  }
  if (th.max_new_files != null && res.files.length > th.max_new_files) {
    res.violations.push({ code: 'TOO_MANY_FILES', msg: '改动文件数 ' + res.files.length + ' > ' + th.max_new_files });
  }
  if (th.max_changed_lines != null && res.changedLines > th.max_changed_lines) {
    res.violations.push({ code: 'TOO_MANY_LINES', msg: '改动行数 ' + res.changedLines + ' > ' + th.max_changed_lines });
  }
  return res;
}

module.exports = { parseUnifiedDiff, changedFiles, filterDiff, checkDiff, cleanPath };
