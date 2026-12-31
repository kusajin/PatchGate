'use strict';
const { spawnSync } = require('child_process');

function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function checkTestCmd(cmd, policy) {
  const flags = (policy.tests && policy.tests.forbidden_test_cmd_flags) || [];
  const violations = [];
  for (const flag of flags) {
    let hit = false;
    if (flag === '-am') hit = /(^|\s)-am(\s|$)/.test(String(cmd || ''));
    else hit = new RegExp(escRe(flag) + '(\\s|=|$)').test(String(cmd || ''));
    if (hit) violations.push({ code: 'FORBIDDEN_TEST_FLAG', msg: '测试命令包含禁用标志 ' + flag });
  }
  return violations;
}

function parseSummary(text) {
  const re = /Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)/g;
  const matches = String(text || '').match(re);
  if (!matches || !matches.length) return null;
  const rows = matches.map(m => {
    const g = m.match(/Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)/);
    return { run: Number(g[1]), failures: Number(g[2]), errors: Number(g[3]), skipped: Number(g[4]) };
  });
  if (rows.length === 1) return rows[0];
  // Maven 多模块输出各模块行 + 末尾汇总行：最后一行 run 覆盖前面各行之和时取汇总行，否则累加多个测试套件
  const prevRun = rows.slice(0, -1).reduce((a, r) => a + r.run, 0);
  const last = rows[rows.length - 1];
  if (last.run >= prevRun) return last;
  return rows.reduce((a, r) => ({
    run: a.run + r.run, failures: a.failures + r.failures,
    errors: a.errors + r.errors, skipped: a.skipped + r.skipped,
  }), { run: 0, failures: 0, errors: 0, skipped: 0 });
}

// spawnSync 超时只杀直接子进程（shell），shell 派生的子进程树（如 mvn → surefire）会残留。
// 用独立 Node 包装进程异步 spawn + 独立进程组，超时时向整组/整树发信号，避免孤儿进程污染 worktree。
const CHILD_HELPER = [
  "'use strict';",
  "const cp = require('child_process');",
  "const [testerPath, cmd, cwd, timeoutMs] = process.argv.slice(1);",
  "const { parseSummary } = require(testerPath);",
  "const MAX_OUT = 64 * 1024 * 1024;",
  "const PREFIX = 'PATCHGATE_TEST_RESULT:';",
  "let out = '', done = false, timedOut = false;",
  "function finish(payload) {",
  "  if (done) return; done = true;",
  "  process.stdout.write(PREFIX + JSON.stringify(Object.assign({ outputTail: out.slice(-2000) }, payload)) + '\\n');",
  "  process.exit(0);",
  "}",
  "let child;",
  "try {",
  "  child = cp.spawn(cmd, {",
  "    cwd, shell: true, encoding: 'utf8',",
  "    detached: process.platform !== 'win32',",
  "    stdio: ['ignore', 'pipe', 'pipe'],",
  "    env: Object.assign({}, process.env, { CI: '1' }),",
  "  });",
  "} catch (e) { finish({ spawnError: { code: e.code || 'SPAWN_ERROR', message: e.message } }); }",
  "if (child) {",
  "  const take = (chunk) => { if (out.length < MAX_OUT) out += chunk.toString('utf8').slice(0, MAX_OUT - out.length); };",
  "  if (child.stdout) child.stdout.on('data', take);",
  "  if (child.stderr) child.stderr.on('data', take);",
  "  function descendants(rootPid) {",
  "    if (process.platform !== 'linux') return [];",
  "    try {",
  "      const fs = require('fs');",
  "      const rows = fs.readdirSync('/proc').filter(x => /^[0-9]+$/.test(x)).map(p => {",
  "        try {",
  "          const st = fs.readFileSync('/proc/' + p + '/stat', 'utf8');",
  "          const close = st.lastIndexOf(')');",
  "          const parts = st.slice(close + 2).trim().split(' ').filter(Boolean);",
  "          return { pid: Number(p), ppid: Number(parts[1]) };",
  "        } catch (e) { return null; }",
  "      }).filter(Boolean);",
  "      const byParent = new Map();",
  "      for (const r of rows) {",
  "        if (!byParent.has(r.ppid)) byParent.set(r.ppid, []);",
  "        byParent.get(r.ppid).push(r.pid);",
  "      }",
  "      const out = [], seen = new Set([rootPid]), stack = [rootPid];",
  "      while (stack.length) {",
  "        const cur = stack.pop();",
  "        for (const pid of byParent.get(cur) || []) {",
  "          if (!seen.has(pid)) { seen.add(pid); out.push(pid); stack.push(pid); }",
  "        }",
  "      }",
  "      return out;",
  "    } catch (e) { return []; }",
  "  }",
  "  function killTree() {",
  "    if (!child || !child.pid) return;",
  "    if (process.platform === 'win32') {",
  "      try { cp.spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' }); } catch (_) {}",
  "    } else {",
  "      // 先快照 /proc 子进程链：setsid 脱离进程组的孙进程不受 -pgid 信号影响，需按 pid 逐个补杀",
  "      const pids = descendants(child.pid);",
  "      try { process.kill(-child.pid, 'SIGTERM'); } catch (_) { try { child.kill('SIGTERM'); } catch (_2) {} }",
  "      for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch (_) {} }",
  "      setTimeout(() => {",
  "        const pids2 = descendants(child.pid);",
  "        try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { try { child.kill('SIGKILL'); } catch (_2) {} }",
  "        for (const pid of pids.concat(pids2)) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} }",
  "      }, 300).unref();",
  "    }",
  "  }",
  "  const timer = setTimeout(() => { timedOut = true; killTree(); }, Math.max(1000, Number(timeoutMs) || 60000));",
  "  child.on('error', (e) => { clearTimeout(timer); finish({ spawnError: { code: e.code || 'SPAWN_ERROR', message: e.message } }); });",
  "  child.on('close', (status, signal) => { clearTimeout(timer); finish({ status, signal, timedOut, summary: parseSummary(out) }); });",
  "}",
].join('\n');

function runTests(cmd, cwd, timeoutMs) {
  const ms = Math.max(1000, Number(timeoutMs) || 60000);
  const r = spawnSync(process.execPath, ['-e', CHILD_HELPER, __filename, String(cmd || ''), String(cwd || ''), String(ms)], {
    encoding: 'utf8', timeout: ms + 10000, maxBuffer: 8 * 1024 * 1024,
    env: Object.assign({}, process.env, { CI: '1' }),
  });
  const lines = String(r.stdout || '').split(/\r?\n/).filter(l => l.startsWith('PATCHGATE_TEST_RESULT:'));
  let p = null;
  for (let i = lines.length - 1; i >= 0 && !p; i--) {
    try { p = JSON.parse(lines[i].slice('PATCHGATE_TEST_RESULT:'.length)); } catch (e) { /* ignore */ }
  }
  const wrapTail = ((r.stdout || '') + '\n' + (r.stderr || '')).slice(-2000);
  if (!p) {
    return {
      ran: false, verdict: 'ENV_UNAVAILABLE', exitCode: null,
      timedOut: !!(r.error && (r.error.code === 'ETIMEDOUT' || /timed?out/i.test(String(r.error.message || '')))),
      summary: null, outputTail: wrapTail,
    };
  }
  const out = p.outputTail || '\n';
  if (p.timedOut) return { ran: false, verdict: 'ENV_UNAVAILABLE', exitCode: null, timedOut: true, summary: null, outputTail: out };
  if (p.spawnError) return { ran: false, verdict: 'ENV_UNAVAILABLE', exitCode: null, timedOut: false, detail: p.spawnError.message, summary: null, outputTail: out };
  if (p.status == null) {
    return { ran: false, verdict: 'ENV_UNAVAILABLE', exitCode: null, timedOut: false, detail: '测试进程被信号中断或不可用', summary: null, outputTail: out };
  }
  return {
    ran: true,
    exitCode: p.status,
    verdict: p.status === 0 ? 'PASS' : 'FAIL',
    timedOut: false,
    summary: p.summary || null,
    outputTail: out,
  };
}

module.exports = { checkTestCmd, parseSummary, runTests };
