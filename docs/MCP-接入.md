# PatchGate MCP 接入（Agent-native 分发入口）

- 更新：2026-12-31
- 用途：让 OpenCode / Cursor / Claude Code 等 AI 编码代理在**提交前主动调用 PatchGate 自检**，把「不信任 AI 修改、只信任验证结果」前移到代理工作流里。

---

## 1. 快速接入

零外部依赖，使用 MCP stdio 传输（JSON-RPC 2.0，换行分隔 JSON）。

将 `examples/mcp-config.json` 中的 `<absolute-path-to-PatchGate>` 替换为实际绝对路径，加入你的 MCP 客户端配置（如 `.mcp.json` / `mcp.json` / IDE 的 MCP 配置）：

```json
{
  "mcpServers": {
    "patchgate": {
      "command": "node",
      "args": ["<absolute-path-to-PatchGate>/scripts/patchgate-mcp.js"]
    }
  }
}
```

或在本目录运行 `npm run mcp` 启动 stdio 服务（由客户端拉起，不要手工常驻）。

---

## 2. 暴露的工具

| 工具 | 用途 | 典型调用时机 |
| --- | --- | --- |
| `patchgate_policy_check` | 校验 `policy.yml`（严格未知字段拒绝） | 接入/修改策略时 |
| `patchgate_brief` | 生成脱敏证据简报（目标、硬约束、不变量、反模式） | **AI 改码前** |
| `patchgate_run` | 隔离 worktree 独立验收补丁（扫描/防假绿/防乱改/真实测试/红→绿） | **AI 改码后、提交前** |
| `patchgate_diagnose` | 失败报告转结构化诊断（原因码、重试分类、修正提示） | 验收失败后回灌给代理 |
| `patchgate_ledger_stats` | 台账统计（通过率、拦截率、失败模式、按日趋势） | 复盘/观测 |
| `patchgate_version` | 版本、协议版本、工具清单 | 连通性检查 |

`patchgate_run` 非 0 时返回 `isError: true` 且带完整结构化裁决（不抛协议错误，便于代理读取 `reason_code`/`checks` 自动修正）。

---

## 3. 推荐代理工作流

```
1. patchgate_brief  → 代理读取硬约束与反模式后再改码
2. 代理生成补丁 fix.diff
3. patchgate_run    → 独立验收（不信任代理自述"测试通过"）
   ├─ PASS → 允许提交 / 提 PR
   └─ FAIL → patchgate_diagnose → 反馈给代理重试（有界轮次）
4. CI 端再跑一次 patchgate run（同一策略、同一台账），防本地绕过
```

> 关键：MCP 自检是**前置防线**，不替代 CI 门禁；两者共用同一 `policy.yml` 与哈希链台账。

---

## 4. 安全边界

- 服务端只通过 stdio 交换 JSON-RPC，不监听网络端口；日志只写 stderr，stdout 严格为 JSON-RPC 消息。
- 工具集**不含**任意 `--fix-cmd` 执行能力，避免代理通过 MCP 触发未受控命令。
- `patchgate_run` 会执行 `policy.tests.cmd`（真实测试命令），因此 `policy.yml` 属于受信任配置：禁止代理随意修改策略文件（应在 CI/人审侧锁定 policy sha256）。
- 台账签名：设置 `PATCHGATE_LEDGER_PRIVKEY`（Ed25519 私钥 PEM 路径）后自动签名；验签方只需 `PATCHGATE_LEDGER_PUBKEY`（见 `docs/QUICKSTART.md`）。

---

## 5. 连通性自检

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"patchgate_version","arguments":{}}}' \
  | node scripts/patchgate-mcp.js 2>/dev/null
```
