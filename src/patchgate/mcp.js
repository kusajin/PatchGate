'use strict';
// MCP（Model Context Protocol）stdio 服务端：让 AI 代理在提交前主动调用 PatchGate 自检。
// 零外部依赖，仅通过 stdin/stdout 交换换行分隔的 JSON-RPC 2.0 消息；日志只写 stderr。
const fs = require('fs');
const path = require('path');
const pkg = require('../../package.json');
const { runGate } = require('./gate');
const { loadPolicy, resolvePolicyPath } = require('./policy');
const { resolvePackDir, loadPack, mergePackIntoPolicy } = require('./pack');
const { parseTargetsArg, loadTargetsFromFile } = require('./targets');
const { buildBrief, renderBriefMarkdown, loadFindings } = require('./brief');
const { buildDiagnostics, renderDiagnosticsMarkdown } = require('./diagnostics');
const { statsLedger } = require('./ledger');

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_NAME = 'patchgate';

const TOOLS = [
  {
    name: 'patchgate_policy_check',
    description: '校验 PatchGate 策略文件（严格未知字段拒绝），返回 sha256 与错误列表。',
    inputSchema: {
      type: 'object',
      properties: { policy_path: { type: 'string', description: 'policy.yml 路径' } },
      required: ['policy_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'patchgate_run',
    description: '在隔离 git worktree 中独立验收补丁：补丁前后扫描 + 防假绿/防乱改 + 真实测试 + 红→绿回放；返回裁决、原因码、检查项。',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: '目标仓库或子目录路径' },
        patch: { type: 'string', description: 'unified diff 文件路径（git diff 输出）' },
        policy: { type: 'string', description: '策略文件路径（默认 <repo>/patchgate.yml）' },
        targets: { type: 'string', description: 'target finding：ruleId@file,ruleId2@file2（diff 模式可省略）' },
        findings: { type: 'string', description: 'SARIF 2.1.0 或 manifest JSON 路径' },
        base: { type: 'string', description: '补丁基线（默认 HEAD）' },
        report: { type: 'string', description: '报告输出路径（.json 同时写 .md）' },
        ledger: { type: 'string', description: '追加式 JSONL 台账路径' },
        mr: { type: 'string', description: 'MR/PR 标识，写入台账便于观测' },
      },
      required: ['repo', 'patch'],
      additionalProperties: false,
    },
  },
  {
    name: 'patchgate_brief',
    description: '修复前生成脱敏证据简报（目标 finding、硬约束、不变量与反模式），供 AI 改码前阅读，减少猜测与越界。',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: '目标仓库路径' },
        policy: { type: 'string', description: '策略文件路径' },
        targets: { type: 'string', description: 'target finding：ruleId@file,ruleId2@file2' },
        findings: { type: 'string', description: 'SARIF 2.1.0 或 manifest JSON 路径' },
        format: { type: 'string', enum: ['json', 'markdown'], description: '输出格式（默认 json）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'patchgate_diagnose',
    description: '把失败的验收报告转成结构化诊断（原因码、是否可重试、作弊分类、失败测试、逐条修正提示）。',
    inputSchema: {
      type: 'object',
      properties: {
        report_path: { type: 'string', description: 'report.json 路径' },
        report: { type: 'object', description: 'report 对象（与 report_path 二选一）' },
        format: { type: 'string', enum: ['json', 'markdown'], description: '输出格式（默认 json）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'patchgate_ledger_stats',
    description: '统计审计台账（通过率、拦截率、作弊拦截、失败模式 Top、按日趋势）。',
    inputSchema: {
      type: 'object',
      properties: {
        ledger_path: { type: 'string', description: 'ledger.jsonl 路径' },
        since: { type: 'string', description: '起始 ISO 时间' },
        until: { type: 'string', description: '截止 ISO 时间' },
        mr: { type: 'string', description: '按 MR/PR ID 过滤' },
        target: { type: 'string', description: '按目标过滤' },
        model: { type: 'string', description: '按模型过滤' },
      },
      required: ['ledger_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'patchgate_version',
    description: '返回 PatchGate 版本、MCP 协议版本与可用工具清单。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function okResult(data, isError) {
  const out = { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] };
  if (isError) out.isError = true;
  return out;
}

function errResult(msg) {
  return okResult({ ok: false, error: String(msg && msg.message ? msg.message : msg) }, true);
}

function loadBriefContext(args) {
  const repo = path.resolve(args.repo || process.cwd());
  const policyPath = resolvePolicyPath(repo, args.policy);
  if (!policyPath) throw new Error('未找到 policy（用 policy 参数指定 patchgate.yml）');
  let pi = loadPolicy(policyPath);
  let policy = pi.policy;
  let packInfo = null;
  if (policy.pack) {
    const pdir = resolvePackDir(policy, repo);
    if (pdir) {
      packInfo = loadPack(pdir);
      policy = mergePackIntoPolicy(policy, packInfo);
    }
  }
  let targets = [];
  if (args.findings) targets = loadTargetsFromFile(path.resolve(args.findings));
  else if (args.targets) targets = parseTargetsArg(args.targets);
  else if (policy.targets && Array.isArray(policy.targets.ids)) targets = parseTargetsArg(policy.targets.ids.join(','));
  const findings = args.findings ? loadFindings(path.resolve(args.findings)) : [];
  const pack = packInfo ? Object.assign({ sha256: packInfo.sha256 }, packInfo.pack, {
    anti_patterns: (packInfo.pack.anti_patterns || []).map(x => (typeof x === 'string' ? { id: x, hint: x } : x)),
  }) : null;
  return { repo, policyPath, policySha256: pi.sha256, policy, pack, targets, findings };
}

function callTool(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  try {
    if (name === 'patchgate_version') {
      return okResult({ name: SERVER_NAME, version: pkg.version, protocol_version: PROTOCOL_VERSION, tools: TOOLS.map(t => t.name) });
    }
    if (name === 'patchgate_policy_check') {
      if (!a.policy_path) throw new Error('policy_path 必填');
      const pi = loadPolicy(path.resolve(a.policy_path));
      const p = pi.policy;
      return okResult({ ok: true, sha256: pi.sha256, mode: (p.targets && p.targets.mode) || 'resolve', tests_required: p.tests.required !== false });
    }
    if (name === 'patchgate_run') {
      if (!a.repo || !a.patch) throw new Error('repo 与 patch 必填');
      const r = runGate({
        repo: path.resolve(a.repo),
        patch: path.resolve(a.patch),
        policy: a.policy ? path.resolve(a.policy) : undefined,
        targets: a.targets,
        findings: a.findings ? path.resolve(a.findings) : undefined,
        base: a.base,
        report: a.report ? path.resolve(a.report) : undefined,
        ledger: a.ledger ? path.resolve(a.ledger) : undefined,
        mr: a.mr,
      });
      const rep = r.report || {};
      return okResult({
        verdict: rep.verdict,
        exit_code: r.exitCode,
        reason_code: rep.reason_code,
        reason: rep.reason,
        target_mode: rep.target_mode,
        targets: rep.targets,
        tests: rep.tests,
        checks: rep.policy_checks,
        rollback: rep.rollback,
        report_path: a.report ? path.resolve(a.report) : null,
      }, r.exitCode !== 0);
    }
    if (name === 'patchgate_brief') {
      const ctx = loadBriefContext(a);
      const brief = buildBrief({
        targets: ctx.targets, findings: ctx.findings, policy: ctx.policy, pack: ctx.pack, repoRoot: ctx.repo,
      });
      return okResult(a.format === 'markdown' ? renderBriefMarkdown(brief) : brief);
    }
    if (name === 'patchgate_diagnose') {
      let rep = a.report;
      if (!rep && a.report_path) rep = JSON.parse(fs.readFileSync(path.resolve(a.report_path), 'utf8'));
      if (!rep) throw new Error('report_path 或 report 必填');
      const d = buildDiagnostics(rep, { previousPatch: a.previous_patch });
      return okResult(a.format === 'markdown' ? renderDiagnosticsMarkdown(d) : d);
    }
    if (name === 'patchgate_ledger_stats') {
      if (!a.ledger_path) throw new Error('ledger_path 必填');
      return okResult(statsLedger(path.resolve(a.ledger_path), {
        since: a.since, until: a.until, mr: a.mr, target: a.target, model: a.model,
      }));
    }
    throw new Error('未知工具: ' + name);
  } catch (e) { return errResult(e); }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
}

// 纯函数：处理单条 JSON-RPC 消息，通知（无 id）返回 null。
function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return rpcError(msg && msg.id, -32600, 'Invalid Request');
  const id = msg.id;
  const p = msg.params || {};
  if (msg.method === 'initialize') {
    return {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
        serverInfo: { name: SERVER_NAME, version: pkg.version },
      },
    };
  }
  if (msg.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (msg.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (msg.method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
  if (msg.method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
  if (msg.method === 'tools/call') {
    if (typeof p.name !== 'string' || !TOOLS.some(t => t.name === p.name)) return rpcError(id, -32602, 'Unknown tool: ' + p.name);
    return { jsonrpc: '2.0', id, result: callTool(p.name, p.arguments || {}) };
  }
  if (id === undefined) return null;
  return rpcError(id, -32601, 'Method not found: ' + msg.method);
}

function startStdioServer(io = {}) {
  const input = io.in || process.stdin;
  const output = io.out || process.stdout;
  const errorOut = io.err || process.stderr;
  let buf = '';
  const send = obj => { output.write(JSON.stringify(obj) + '\n'); };
  input.setEncoding('utf8');
  input.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); }
      catch (e) { send(rpcError(null, -32700, 'Parse error')); continue; }
      try {
        const resp = handleMessage(msg);
        if (resp) send(resp);
      } catch (e) {
        errorOut.write('[patchgate-mcp] ' + (e && e.stack ? e.stack : e) + '\n');
        if (msg && msg.id !== undefined) send(rpcError(msg.id, -32603, 'Internal error: ' + (e && e.message ? e.message : e)));
      }
    }
  });
  errorOut.write('[patchgate-mcp] ready (stdio, protocol ' + PROTOCOL_VERSION + ')\n');
}

module.exports = { TOOLS, PROTOCOL_VERSION, handleMessage, callTool, startStdioServer };
