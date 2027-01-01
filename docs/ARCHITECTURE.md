# PatchGate 架构与参考（ARCHITECTURE）

- 更新：2026-12-30
- 用途：一页看懂 PatchGate 的架构、验证阶段流、退出码/检查码速查、已知限制与性能基线。

---

## 1. 定位与边界

> 不信任 AI 的修改，只信任验证结果。

PatchGate 是**模型无关的 AI 改码独立验收门**：输入任意 AI 补丁（diff/commit/PR），输出独立裁决（PASS/FAIL）、回滚、报告与审计台账。

**明确不做**：自研扫描引擎、AI 编码、部署/运维回滚、运行时防护、SaaS 多租户。

---

## 2. 三层架构（Core / CLI / 适配器）

```
┌─ 适配器层（CLI / CI / GUI / MCP，均为薄壳）──────────────┐
│  bin/patchgate   ci/github-actions   ci/gitlab-ci        │
│  ci/pr-summary.js   scripts/patchgate-mcp.js (MCP stdio)  │
│  (未来) GUI / pre-commit hook                             │
└──────────────────────────┬──────────────────────────────┘
                           │ 稳定 JSON 契约（report.json / --events NDJSON / 退出码）
┌──────────────────────────▼──────────────────────────────┐
│  Core  src/patchgate/                                    │
│  gate.js      runGate() 主流程（返回结构化结果，不 print/exit）│
│  policy.js    policy.yml 解析 + 严格校验                 │
│  diff.js      统一 diff 解析 + 防乱改检查                 │
│  targets.js   SARIF / manifest / targets 解析            │
│  git.js       隔离 worktree 管理                         │
│  scanner.js   内置 galamoth-scan 适配                    │
│  adapters.js  外部扫描器 SARIF/原生输出归一化             │
│  tester.js    测试执行 + 红→绿回放                        │
│  mutation.js  变异测试反假测试（test effectiveness score）│
│  report.js    JSON / Markdown 报告                       │
│  redact.js    凭据/高熵字面量脱敏                        │
│  ledger.js    JSONL 哈希链 + HMAC/Ed25519 签名 + 统计      │
│  brief.js / diagnostics.js / loop.js   提准闭环           │
│  bench.js     A/B 基准                                   │
└──────────────────────────┬──────────────────────────────┘
                           │
┌──────────────────────────▼──────────────────────────────┐
│  种子复用层（galamoth v0.2.26 复制）                      │
│  src/enhance.js  src/scan.js  src/g0.js  src/verify.js …  │
│  rules/  agents/  packs/payment-v0/                      │
└─────────────────────────────────────────────────────────┘
```

设计原则：核心引擎 headless；CLI/CI/GUI 只是适配器；所有能力先有稳定 JSON 契约（报告、事件、错误码、run_id），GUI 不解析人读文本。

---

## 3. 验证阶段流（`runGate`）

```
preflight → pre_scan → apply_patch → policy_check → contract_check → artifact_check → post_scan → anti_evasion → tests → mutation → verdict → report
```

| 阶段 | 做什么 | 失败退出码 |
| --- | --- | --- |
| `preflight` | 校验输入/仓库/policy/pack；定位 base commit；解析 diff 文件列表 | 3 `INVALID_INPUT` |
| `pre_scan` | 隔离 worktree 内补丁前扫描（内置 + 外部）；校验目标（resolve 模式） | 2 `ENV_UNAVAILABLE` / 5 `INVALID_TARGET` |
| `apply_patch` | 应用补丁 + 候选提交；确认工作区干净 | 6 `PATCH_FAILED` |
| `policy_check` | 防乱改检查（禁改路径/越界/测试作弊/规模/安全不变量 CI-10）+ 测试命令禁用标志 | 7 `POLICY_VIOLATION` |
| `contract_check` | CI-05：临时 base worktree 与候选提交的公共签名 diff（Java） | 7 `CONTRACT_*` |
| `artifact_check` | CI-14：symlink / 超大文件 | 7 `SYMLINK_FILE` |
| `post_scan` | 补丁后扫描；目标是否消失；新增 High/Critical 阈值 | 1 `TARGET_STILL_PRESENT` / 7 `POLICY_VIOLATION` |
| `anti_evasion` | CI-11：换规则集独立复扫 + 字符串拆分/压制注解启发式 | 7 `EVASION_SUSPECTED`（enforce） |
| `tests` | 执行测试命令 + 防假绿（跳过/篡改/弱化）+ 可选红→绿回放（编译失败不算有效红） | 4 `TEST_FAILED` / 2 `ENV_UNAVAILABLE` / 7 |
| `mutation` | 可选变异测试（test effectiveness score） | 2 / 7 `MUTATION_SCORE_LOW` |
| `verdict` | 汇总裁决（PASS / FAIL / REVIEW） | — |
| `report` | 写 report.json/md、台账、事件 | — |

每个阶段以事件形式输出（`--events` NDJSON）：`{stage, status, detail, ts}`，status ∈ `start|ok|fail|skip|warn`。

---

## 4. 退出码速查

| 退出码 | 常量 | 含义 | 处理建议 |
| --- | --- | --- | --- |
| 0 | `PASS` | 通过 | — |
| 1 | `TARGET_STILL_PRESENT` | 目标补丁后仍阻断 | 修复不彻底，继续改 |
| 2 | `ENV_UNAVAILABLE` | 环境不可用（扫描器/工具链/依赖） | 检查工具是否安装、依赖是否可解析 |
| 3 | `INVALID_INPUT` | 输入非法（参数/策略/仓库） | 检查参数与 policy 文件 |
| 4 | `TEST_FAILED` | 测试失败 | 看 `report.json` 的 `tests.output_tail` |
| 5 | `INVALID_TARGET` | 无效目标（补丁前不存在/不阻断/空目标） | 核对 target 或改用 diff 模式 |
| 6 | `PATCH_FAILED` | 补丁应用/候选提交失败 | 检查 diff 与 base 是否匹配 |
| 7 | `POLICY_VIOLATION` | 策略违规（禁改路径/测试作弊/新增高危/安全不变量/契约变更等） | 看 `violations[].code` |
| 8 | `ROLLBACK_FAILED` | 回滚失败 | 检查隔离 worktree 状态 |
| 9 | `REVIEW_REQUIRED` | 机械检查通过，需人工评审（`human_review.mode: required/on_risk`） | 按 `human_review.triggers` 人审后 `patchgate review approve/reject` 留痕；CI 对 exit 9 放行并标注 REVIEW |

---

## 5. 检查码（`violations[].code`）速查

**防乱改 / 测试作弊（`diff.js`）**

| 检查码 | 含义 |
| --- | --- |
| `FORBIDDEN_PATH` | 改了禁止路径（构建文件/CI 配置等） |
| `OUT_OF_SCOPE` | 超出 `allowed_paths` 允许范围 |
| `TEST_DISABLED` | 新增 `@Disabled`/`@Ignore`/`assumeTrue(false)`/`.skip(` |
| `TEST_MODIFIED` | 修改了已有测试 |
| `TEST_DELETED` | 删除了测试 |
| `ASSERTIONS_WEAKENED` | 断言减少/弱化 |
| `FORMATTING_ONLY` | 纯格式/噪声改动 |
| `BINARY_FILE` | 改动含二进制文件 |
| `TOO_MANY_FILES` | 变更文件数超阈值 |
| `TOO_MANY_LINES` | 变更行数超阈值 |

**扫描 / 测试（`gate.js`）**

| 检查码 | 含义 |
| --- | --- |
| `NEW_CRITICAL` / `NEW_HIGH` | 新增 Critical/High finding 超阈值 |
| `SKIPPED_TESTS` | 测试被跳过 |
| `NO_TEST_CMD` | `tests.required=true` 但未配置 `cmd` |
| `RED_GREEN_APPLY` / `RED_GREEN_NOT_RED` / `RED_GREEN_NO_TEST` | 红→绿回放失败（无法应用 / 旧代码不红 / 无新增测试） |
| `MUTATION_SCORE_LOW` | 变异测试杀死率低于 `tests.mutation.min_score`（疑似假测试/无效测试） |

**提准闭环（`loop.js`）**：重复失败签名触发 `CIRCUIT_BREAKER` 早停；`diagnose` 输出 `retry_class` ∈ `retryable` / `cheat-suspected` / `not-retryable`。

---

## 6. 已知限制 / 威胁模型（门禁挡不住什么）

| 限制 | 说明 | 缓解 |
| --- | --- | --- |
| 测试本身写错 | 门禁只保证「测试通过」，不保证测试测对了东西 | `tests.mutation` 变异测试（已落地基线）+ 人审 |
| 扫描器漏报 | 内置规则有限，外部扫描器也可能漏 | 多扫描器 + 第二模型复扫（ROADMAP） |
| 人审跳过 | 门禁不替代人审；diff 模式尤其如此 | 策略要求 + 流程约束 |
| 测试命令覆盖面 | scoped 测试只跑少数类，通过≠全量回归 | 按变更模块补全；影响分析（ROADMAP） |
| 环境差异 | 本地通过、CI 失败（如 JDK 版本） | 固定工具链（ADR-009） |
| AI 代理绕过 | AI 可能改测试/改策略凑绿 | 防乱改检查 + 禁改路径（已实现） |

---

## 7. 性能基线（参考，非 SLA）

| 场景 | 耗时 | 说明 |
| --- | --- | --- |
| 本地 CI 试运行 PASS | ~54s | 真实 CFD 单模块 Maven，含内置扫描 + 外部 SARIF |
| 本地 CI 试运行作弊 FAIL | ~94s | 目标 resolved + 测试 PASS 仍被 `FORBIDDEN_PATH` 拦 |
| 本地 CI 试运行无效目标 FAIL | ~35s | 补丁前 `not-found` → `INVALID_TARGET` |
| 真实仓 PASS（payment-service） | ~93–94s | 真实 Maven 单测 |
| 真实仓全链路（外部 SARIF + pack + 签名台账） | ~3m22s | 含红→绿回放 |

> 主要耗时来自内置扫描与 Maven 启动；作为 MR 门禁可接受。

---

## 8. 关键文件索引

| 路径 | 作用 |
| --- | --- |
| `src/patchgate/gate.js` | 验证主流程 `runGate()` |
| `src/patchgate/policy.js` | 策略解析与严格校验 |
| `src/patchgate/diff.js` | diff 解析与防乱改 |
| `src/patchgate/ledger.js` | 哈希链台账 + HMAC/Ed25519 签名 + 统计 |
| `src/patchgate/loop.js` | 有界重试闭环 |
| `src/patchgate/bench.js` | A/B 基准 |
| `src/patchgate/mcp.js` / `scripts/patchgate-mcp.js` | MCP stdio 服务端（agent-native 自检入口，6 个工具） |
| `bin/patchgate` | CLI 入口 |
| `ci/github-actions/action.yml` | GitHub composite action |
| `ci/pr-summary.js` | PR 评论摘要 |
| `schema/policy.schema.json` | policy JSON Schema |
| `packs/payment-v0/` | 支付场景包 |
| `examples/` | 策略示例与 A/B 规则 |
