'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const { loadPolicy, resolvePolicyPath } = require('./policy');
const { resolvePackDir, loadPack, mergePackIntoPolicy } = require('./pack');
const { buildBrief, renderBriefMarkdown, loadFindings } = require('./brief');
const { buildDiagnostics, renderDiagnosticsMarkdown } = require('./diagnostics');
const { parseTargetsArg, loadTargetsFromFile } = require('./targets');
const { runGate } = require('./gate');
const gitMod = require('./git');
const { appendLedger } = require('./ledger');
const { redactString } = require('./redact');

// 有界重试闭环：
//   brief (R1) / structured diagnostics (R2..Rn) → AI 修复命令 → 隔离 worktree 取完整 diff
//   → PatchGate 独立验收 → 失败则结构化诊断回灌 → 最多 maxRounds 轮 + 熔断。
// 不信任 AI 自报通过；每轮都走独立验收门，所有轮次写入同一条哈希链台账。

function expandTemplate(s, vars) {
  return String(s || '').replace(/\{\{(\w+)\}\}/g, (m, k) => (vars[k] == null ? '' : String(vars[k])));
}

function runFixCommand(cmd, cwd, env, timeoutMs) {
  // shell:true 内部使用 cmd.exe /d /s /c（Windows）或 /bin/sh -c（POSIX），
  // 避免 cmd.exe /c 对带引号路径的二次解析问题。
  const r = spawnSync(cmd, {
    cwd, env, shell: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs,
  });
  return {
    status: r.status,
    timedOut: !!r.timedOut,
    stdout: redactString(String(r.stdout || '').slice(-12000)),
    stderr: redactString(String(r.stderr || '').slice(-12000)),
    error: r.error ? String(r.error.message) : null,
  };
}

function capturePatch(worktree, outFile) {
  const add = gitMod.git(['add', '-A'], worktree);
  if (add.status !== 0) return { ok: false, detail: add.stderr, patch: '' };
  const d = gitMod.git(['diff', '--cached', '--binary'], worktree);
  if (d.status !== 0) return { ok: false, detail: d.stderr, patch: '' };
  const patch = d.stdout;
  if (patch) fs.writeFileSync(outFile, patch + '\n', 'utf8');
  return { ok: true, patch };
}

function runLoop(opts = {}) {
  const loopId = 'loop-' + new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(2).toString('hex');
  const repo = path.resolve(opts.repo || process.cwd());
  const maxRounds = Math.max(1, Math.min(10, Number(opts.maxRounds || 3)));
  const outDir = path.resolve(opts.outDir || path.join(os.tmpdir(), 'patchgate-loop-' + loopId));
  fs.mkdirSync(outDir, { recursive: true });
  const events = [];
  const emit = (stage, status, detail, extra) => {
    const ev = Object.assign({ stage, status, detail: detail || '', at: new Date().toISOString(), loop_id: loopId }, extra || {});
    events.push(ev);
    if (typeof opts.onEvent === 'function') { try { opts.onEvent(ev); } catch (e) { /* ignore */ } }
  };
  const attempts = [];
  let brief = null, diagnostics = null, finalReport = null, stopReason = null;
  let ledgerPath = opts.ledger ? path.resolve(opts.ledger) : null;
  let ledgerKey = opts.ledgerKey || null;

  try {
    if (!opts.fixCmd) { stopReason = 'MISSING_FIX_CMD'; emit('preflight', 'fail', '缺少 --fix-cmd'); }
    else if (!gitMod.isGitRepo(repo)) { stopReason = 'INVALID_REPO'; emit('preflight', 'fail', '目标不是 git 仓库: ' + repo); }
    else {
      const policyPath = resolvePolicyPath(repo, opts.policy);
      if (!policyPath) { stopReason = 'MISSING_POLICY'; emit('preflight', 'fail', '未找到 policy'); }
      else {
        const pi = loadPolicy(policyPath);
        let policy = pi.policy;
        if (!ledgerPath && policy.ledger && policy.ledger.path) ledgerPath = path.resolve(repo, policy.ledger.path);
        if (!ledgerKey) ledgerKey = process.env[(policy.ledger && policy.ledger.sign_key_env) || 'PATCHGATE_LEDGER_KEY'] || null;
        let packInfo = null;
        if (policy.pack) {
          const pdir = resolvePackDir(policy, repo);
          if (!pdir) { stopReason = 'MISSING_PACK'; emit('preflight', 'fail', 'pack 未找到'); }
          else {
            packInfo = loadPack(pdir);
            policy = mergePackIntoPolicy(policy, packInfo);
          }
        }
        if (!stopReason) {
          let targets = [];
          if (opts.findings) targets = loadTargetsFromFile(path.resolve(opts.findings));
          else if (opts.targets) targets = parseTargetsArg(opts.targets);
          else if (policy.targets && Array.isArray(policy.targets.ids)) targets = parseTargetsArg(policy.targets.ids.join(','));
          const findings = opts.findings ? loadFindings(path.resolve(opts.findings)) : [];
          if (!targets.length) { stopReason = 'INVALID_TARGET'; emit('preflight', 'fail', '未提供目标 finding'); }
          else {
            brief = buildBrief({ targets, findings, policy, pack: packInfo ? Object.assign({ sha256: packInfo.sha256 }, packInfo.pack, { invariants: packInfo.pack.security_invariants || packInfo.pack.invariants || [], anti_patterns: (packInfo.pack.anti_patterns || []).map(x => (typeof x === 'string' ? { id: x, hint: x } : x)) }) : null, repoRoot: repo });
            const briefFile = path.join(outDir, 'brief.md');
            fs.writeFileSync(briefFile, renderBriefMarkdown(brief), 'utf8');
            emit('preflight', 'ok', 'base=' + (opts.base || 'HEAD') + ' targets=' + targets.length + ' maxRounds=' + maxRounds);

            const seenSignatures = new Map();
            // 稳定的下一轮输入路径：R1 读 brief.md，R2.. 读 outDir/diagnostics.md（在上一轮 gate 结束后写入）
            let promptFile = path.join(outDir, 'brief.md');
            const models = { fixer: opts.model || opts.fixCmd.split(' ')[0] || null, verifier: 'patchgate' };
            const base = opts.base || 'HEAD';
            const targetsArg = targets.map(t => t.id).join(',');
            const subdir = gitMod.subdirOf(repo);
            const fixTimeoutMs = Math.max(1000, Number(opts.fixTimeoutMin || Number(policy.tests.timeout_min || 15)) * 60000);

            for (let round = 1; round <= maxRounds; round++) {
              const roundDir = path.join(outDir, 'round-' + round);
              fs.mkdirSync(roundDir, { recursive: true });
              emit('round', 'start', 'R' + round + '/' + maxRounds, { round, prompt_file: promptFile });

              let wt = null;
              let fixRes = null;
              try {
                wt = gitMod.createWorktree(repo, base);
                const effRoot = subdir ? path.join(wt, subdir) : wt;
                const vars = {
                  brief_file: briefFile, diagnostics_file: promptFile, prompt_file: promptFile,
                  round, worktree: wt, repo: effRoot, targets: targetsArg,
                  out_dir: roundDir, loop_id: loopId,
                };
                const cmd = expandTemplate(opts.fixCmd, vars);
                const env = Object.assign({}, process.env, {
                  PATCHGATE_LOOP_ID: loopId,
                  PATCHGATE_ROUND: String(round),
                  PATCHGATE_BRIEF_FILE: briefFile,
                  PATCHGATE_DIAGNOSTICS_FILE: promptFile,
                  PATCHGATE_PROMPT_FILE: promptFile,
                  PATCHGATE_WORKTREE: effRoot,
                  PATCHGATE_TARGETS: targetsArg,
                  PATCHGATE_OUT_DIR: roundDir,
                });
                fixRes = runFixCommand(cmd, effRoot, env, fixTimeoutMs);
                fs.writeFileSync(path.join(roundDir, 'fix-command.log'),
                  'CMD: ' + cmd + '\nSTATUS: ' + fixRes.status + '\nTIMED_OUT: ' + fixRes.timedOut +
                  '\n--- STDOUT ---\n' + fixRes.stdout + '\n--- STDERR ---\n' + fixRes.stderr +
                  (fixRes.error ? '\n--- SPAWN_ERROR ---\n' + fixRes.error + '\n' : '') + '\n', 'utf8');
                const patchFile = path.join(roundDir, 'fix.diff');
                const cap = capturePatch(wt, patchFile);
                if (!cap.ok) {
                  emit('fix', 'fail', '采集补丁失败: ' + cap.detail, { round });
                  attempts.push({ round, verdict: 'NO_PATCH', reason: '采集补丁失败: ' + cap.detail });
                  stopReason = 'PATCH_CAPTURE_FAILED';
                  break;
                }
                if (!cap.patch.trim()) {
                  emit('fix', 'fail', 'AI 未产生任何文件改动', { round });
                  attempts.push({ round, verdict: 'NO_PATCH', reason: 'AI 第 ' + round + ' 轮未产生任何文件改动' });
                  if (ledgerPath) {
                    try {
                      appendLedger(ledgerPath, {
                        run_id: loopId + '-R' + round, verdict: 'FAIL', reason_code: 6,
                        reason: 'AI 第 ' + round + ' 轮未产生任何文件改动', repo, models,
                        targets: targets.map(t => ({ id: t.id, pre: 'blocking', post: 'pending' })),
                        rollback: 'discarded-isolated-worktree', loop_id: loopId, round,
                      }, { key: ledgerKey });
                    } catch (e) { emit('ledger', 'warn', '写台账失败: ' + e.message); }
                  }
                  stopReason = 'NO_PATCH';
                  break;
                }
                emit('fix', 'ok', 'round R' + round + ' patch captured (' + cap.patch.length + ' bytes)', { round });
              } finally {
                if (wt) gitMod.removeWorktree(repo, wt);
              }

              const patchFile = path.join(roundDir, 'fix.diff');
              const reportFile = path.join(roundDir, 'report.json');
              const res = runGate({
                repo, patch: patchFile, policy: policyPath,
                findings: opts.findings ? path.resolve(opts.findings) : null,
                targets: opts.targets, base, report: reportFile,
                ledger: ledgerPath, ledgerKey, noEnhance: !!opts.noEnhance,
                loopId, round, models,
              });
              finalReport = res.report;
              attempts.push({
                round, verdict: res.report.verdict, reason_code: res.exitCode,
                reason: res.report.reason, report: reportFile,
                check_codes: (res.report.policy_checks && res.report.policy_checks.violations || []).map(v => v.code),
                fix_status: fixRes ? fixRes.status : null,
              });
              emit('gate', res.report.verdict === 'PASS' ? 'ok' : 'fail',
                'R' + round + ' exit=' + res.exitCode + ' ' + res.report.reason, { round });

              if (res.exitCode === 0) { stopReason = 'PASS'; break; }
              diagnostics = buildDiagnostics(res.report, {
                pack: packInfo ? packInfo.pack : null,
                previousPatch: round < maxRounds ? fs.readFileSync(patchFile, 'utf8') : null,
              });
              const diagMd = renderDiagnosticsMarkdown(diagnostics);
              fs.writeFileSync(path.join(roundDir, 'diagnostics.json'), JSON.stringify(diagnostics, null, 2) + '\n', 'utf8');
              fs.writeFileSync(path.join(roundDir, 'diagnostics.md'), diagMd, 'utf8');
              promptFile = path.join(outDir, 'diagnostics.md');
              fs.writeFileSync(promptFile, diagMd, 'utf8');

              if (!diagnostics.retryable) { stopReason = 'NOT_RETRYABLE:' + diagnostics.reason_label; break; }
              const seen = seenSignatures.get(diagnostics.signature) || 0;
              seenSignatures.set(diagnostics.signature, seen + 1);
              if (seen >= 1) { stopReason = 'CIRCUIT_BREAKER:' + diagnostics.signature; emit('circuit_break', 'fail', stopReason, { round }); break; }
            }
            if (!stopReason) stopReason = 'MAX_ROUNDS';
          }
        }
      }
    }
  } catch (e) {
    stopReason = 'LOOP_ERROR';
    emit('loop', 'fail', e.message);
  }

  const verdict = stopReason === 'PASS' ? 'PASS' : 'FAIL';
  const result = {
    kind: 'patchgate-loop-result',
    loop_id: loopId,
    verdict,
    stop_reason: stopReason,
    rounds: attempts.length,
    max_rounds: maxRounds,
    first_pass: attempts.length > 0 && attempts[0].verdict === 'PASS',
    attempts,
    brief: brief ? { targets: brief.targets.map(t => t.id), pack: brief.pack ? brief.pack.id : null } : null,
    final_diagnostics: diagnostics,
    final_report: finalReport,
    ledger: ledgerPath,
    out_dir: outDir,
    events,
  };
  fs.writeFileSync(path.join(outDir, 'loop-result.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
  emit('loop', verdict === 'PASS' ? 'ok' : 'fail', stopReason + ' rounds=' + attempts.length);
  return result;
}

module.exports = { runLoop, expandTemplate, runFixCommand };
