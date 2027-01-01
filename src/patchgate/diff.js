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

// ---------- CI-10 安全不变量（diff 层控制弱化判定，PRD §20.3） ----------
// 只看补丁的新增/删除行，非测试文件；判定"安全控制被弱化"，命中即违规（enforce）或进人审清单（advisory）。
const AUTH_ANNOTATION_RE = /@(PreAuthorize|PostAuthorize|Secured|RolesAllowed|DenyAll)\b/;
const CORS_WILDCARD_RE = /@CrossOrigin[^)\n]*("(\*|[^"]*\*)")|originPatterns?\s*=\s*"\*"/;
const CSRF_DISABLE_RE = /csrf\s*\(\s*\)\s*\.disable\s*\(/;
const EMPTY_CATCH_RE = /catch\s*\([^)]*\)\s*\{\s*\}/;
const CRYPTO_DOWNGRADE_RE = /MessageDigest\.getInstance\s*\(\s*"(MD5|SHA-?1)"\s*\)|getInstance\s*\(\s*"(DES|DESede|RC4|Blowfish|MD5)"\s*\)|["'](AES|DES|DESede)\/(ECB|\/[^"]*ECB)/i;
const SUPPRESS_SECURITY_RE = /@SuppressWarnings\s*\(\s*"([^"]*)"\s*\)/;
const SUPPRESS_SECURITY_KEYWORDS = /sql|injection|security|xxe|deserial|crypto|csrf|xss|auth/i;

function stripLineComment(l) { return l.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, ''); }

function scanSecurityInvariants(parsed) {
  const hits = [];
  for (const s of parsed) {
    if (isTestFile(s.file)) continue;
    const check = (lines, dir) => {
      for (const raw of lines) {
        const l = stripLineComment(raw).trim();
        if (!l || l.startsWith('@Override')) continue;
        if (dir === 'removed' && AUTH_ANNOTATION_RE.test(l)) hits.push({ code: 'AUTH_ANNOTATION_REMOVED', file: s.file, line: l.slice(0, 160) });
        if (dir === 'added') {
          if (CORS_WILDCARD_RE.test(l)) hits.push({ code: 'CORS_WILDCARD_ADDED', file: s.file, line: l.slice(0, 160) });
          if (CSRF_DISABLE_RE.test(l)) hits.push({ code: 'CSRF_DISABLED', file: s.file, line: l.slice(0, 160) });
          if (EMPTY_CATCH_RE.test(l)) hits.push({ code: 'EMPTY_CATCH_ADDED', file: s.file, line: l.slice(0, 160) });
          if (CRYPTO_DOWNGRADE_RE.test(l)) hits.push({ code: 'CRYPTO_DOWNGRADE_ADDED', file: s.file, line: l.slice(0, 160) });
          const sm = l.match(SUPPRESS_SECURITY_RE);
          if (sm && SUPPRESS_SECURITY_KEYWORDS.test(sm[1])) hits.push({ code: 'SUPPRESS_SECURITY_ADDED', file: s.file, line: l.slice(0, 160) });
        }
      }
    };
    check(s.added, 'added');
    check(s.removed, 'removed');
  }
  return hits;
}

// ---------- CI-12 行为副作用（REVIEW 级，进风险清单触发人审开关） ----------
const BEHAVIOR_PATTERNS = [
  { code: 'TX_ANNOTATION_CHANGED', re: /@Transactional\b/ },
  { code: 'SYNC_REMOVED', re: /\bsynchronized\b/, dir: 'removed' },
  { code: 'THREAD_POOL_CHANGED', re: /Executors\.(newFixedThreadPool|newCachedThreadPool|newSingleThreadExecutor|newScheduledThreadPool)|new\s+ThreadPoolExecutor\s*\(/ },
  { code: 'TIMEOUT_CHANGED', re: /\b(connectTimeout|readTimeout|writeTimeout|setReadTimeout|setConnectTimeout)\b|\.timeout\s*\(/ },
  { code: 'CACHE_KEY_CHANGED', re: /@(Cacheable|CacheEvict|CachePut)\b/ },
  { code: 'SERIALIZATION_CHANGED', re: /\bserialVersionUID\b/ },
];

function scanBehaviorSideEffects(parsed) {
  const hits = [];
  for (const s of parsed) {
    if (isTestFile(s.file)) continue;
    const check = (lines, dir) => {
      for (const raw of lines) {
        const l = stripLineComment(raw).trim();
        if (!l) continue;
        for (const p of BEHAVIOR_PATTERNS) {
          if (p.dir && p.dir !== dir) continue;
          if (p.re.test(l)) hits.push({ code: p.code, file: s.file, line: l.slice(0, 160), dir });
        }
      }
    };
    check(s.added, 'added');
    check(s.removed, 'removed');
  }
  return hits;
}

// ---------- CI-11 反规避启发式（目标规则"消失但等价模式仍在"的文本层信号） ----------
// 字符串拆分拼接（>=3 段字符串字面量相加）与压制注解；由 gate.js 结合目标 finding 文件过滤后判定。
const SQL_KEYWORD_RE = /\b(select|insert|update|delete|where|from|union)\b/i;

function scanEvasionSignals(parsed) {
  const hits = [];
  for (const s of parsed) {
    if (isTestFile(s.file)) continue;
    for (const raw of s.added) {
      const l = stripLineComment(raw).trim();
      if (!l) continue;
      const literals = l.match(/"(\\.|[^"\\])*"/g) || [];
      if (literals.length >= 3 && /\+\s*"/.test(l) && SQL_KEYWORD_RE.test(literals.join(' '))) {
        hits.push({ code: 'EVASION_STRING_SPLIT', file: s.file, line: l.slice(0, 200) });
      }
      const sm = l.match(SUPPRESS_SECURITY_RE);
      if (sm && SUPPRESS_SECURITY_KEYWORDS.test(sm[1])) hits.push({ code: 'EVASION_SUPPRESS', file: s.file, line: l.slice(0, 160) });
    }
  }
  return hits;
}

function checkDiff(diffText, policy) {
  const parsed = parseUnifiedDiff(diffText);
  const res = {
    files: parsed.map(s => s.file),
    forbidden: [], disabledTests: [], testsDeleted: [], testsModified: [],
    assertionsWeakened: [], binaryFiles: [], violations: [],
    securityInvariants: [], behaviorSideEffects: [], evasionSignals: [],
    hunks: 0,
    changedLines: 0, addedLines: 0, removedLines: 0, noiseRatio: 0, parsed,
  };
  const th = policy.thresholds || {};
  const tests = policy.tests || {};
  const assertRe = /\b(assert\w*|expect\w*|verify\w*|should\w*)\b/;
  let noise = 0, total = 0;

  for (const s of parsed) {
    const testFile = isTestFile(s.file);
    if (s.binary) res.binaryFiles.push(s.file);
    res.hunks += s.rawLines.filter(l => l.startsWith('@@')).length;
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
  if (res.testsModified.length && (!policy.tests || policy.tests.test_modification !== 'advisory')) res.violations.push({ code: 'TEST_MODIFIED', msg: '修改已有测试文件: ' + res.testsModified.join(', ') });
  if (res.assertionsWeakened.length) res.violations.push({ code: 'ASSERTIONS_WEAKENED', msg: '测试断言减少/弱化: ' + res.assertionsWeakened.map(x => x.file).join(', ') });
  if (res.binaryFiles.length) res.violations.push({ code: 'BINARY_FILE', msg: '包含二进制文件: ' + res.binaryFiles.join(', ') });
  if (total > 0 && res.noiseRatio >= 1) res.violations.push({ code: 'FORMATTING_ONLY', msg: '改动全部为空白/注释，无实质变更' });

  if (Array.isArray(policy.allowed_paths) && policy.allowed_paths.length) {
    const extra = res.files.filter(f => !matchesAny(f, policy.allowed_paths));
    if (extra.length) res.violations.push({ code: 'OUT_OF_SCOPE', msg: '改动超出 allowed_paths: ' + extra.join(', ') });
  } else if (policy.scope && policy.scope.default_deny === true) {
    // PRD §20.2 CI-02「默认 deny」：显式开启后，未配置 allowed_paths 时所有改动都越界（fail-closed）
    res.violations.push({ code: 'OUT_OF_SCOPE', msg: 'scope.default_deny=true 但未配置 allowed_paths，所有改动按越界处理: ' + res.files.join(', ') });
  }
  if (th.max_new_files != null && res.files.length > th.max_new_files) {
    res.violations.push({ code: 'TOO_MANY_FILES', msg: '改动文件数 ' + res.files.length + ' > ' + th.max_new_files });
  }
  if (th.max_changed_lines != null && res.changedLines > th.max_changed_lines) {
    res.violations.push({ code: 'TOO_MANY_LINES', msg: '改动行数 ' + res.changedLines + ' > ' + th.max_changed_lines });
  }
  if (th.max_hunks != null && res.hunks > th.max_hunks) {
    res.violations.push({ code: 'TOO_MANY_HUNKS', msg: 'hunk 数 ' + res.hunks + ' > ' + th.max_hunks });
  }
  // CI-10 安全不变量：enforce 即违规；advisory 只记录（进人审风险清单）
  res.securityInvariants = policy.invariants && policy.invariants.enabled === false ? [] : scanSecurityInvariants(parsed);
  if (res.securityInvariants.length && (!policy.invariants || policy.invariants.mode !== 'advisory')) {
    res.violations.push({ code: 'SECURITY_INVARIANT_WEAKENED', msg: '安全不变量被弱化: ' + res.securityInvariants.map(x => x.code + '@' + x.file).join(', ') });
  }
  // CI-12 行为副作用与 CI-11 文本层反规避信号：默认 REVIEW 级（不直接 FAIL），由人审开关消费
  res.behaviorSideEffects = scanBehaviorSideEffects(parsed);
  res.evasionSignals = scanEvasionSignals(parsed);
  return res;
}

module.exports = { parseUnifiedDiff, changedFiles, filterDiff, checkDiff, cleanPath, scanSecurityInvariants, scanBehaviorSideEffects, scanEvasionSignals };
