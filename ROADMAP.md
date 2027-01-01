# PatchGate 后续计划与长期发展规划（ROADMAP）

- 更新：2026-12-31
- 用途：把「接下来做什么 / 长远怎么走」收拢到一处。设计依据见 `docs/PRD-PatchGate-AI改码独立验收门.md`（§7 版本规划、§14 里程碑、§19 GUI 演进、§26 护城河、§27 短期计划），进度见 `PROGRESS.md`。

## 0. 一句话结论

MVP 与真实 CI 链路已经跑通；**当前处在「从 MVP 走向可推广的生产门禁」的阶段**。短期重点是把它变成**可信、可推广、有人用**的门禁；长期靠**更深的验证能力 + 数据资产 + 分发入口 + 闭环学习**建立壁垒。

---

## 1. 阶段路线（从 PRD §7/§14 对齐实际进度）

| 阶段 | PRD 原计划 | 实际状态 | 说明 |
| --- | --- | --- | --- |
| Phase 0 前置 | 修 runner 雷B/雷C；CFD 试点 | ✅ 已完成（以 PatchGate 隔离 worktree 取代 runner 修补） | 雷B/雷C 的根因已被隔离 worktree + 禁 `-am` 策略消解 |
| MVP v0.1 | CLI + 隔离 + policy + 复扫 + 防假绿 + 回滚 + 报告 + CI 模板 + payment-v0 | ✅ 已完成 | 见 `PROGRESS.md` 能力表 |
| V1 v0.2 | 多扫描器适配、PR 评论、台账、多模型交叉、pack 机制、失败反馈轮次 | ✅ 功能已全部落地 | 多扫描器预设、PR 评论、台账、`brief/diagnose/loop`、pack、多模型交叉验证（`cross` + `policy.models`）均已实现；真实模型效果数据待采集 |
| V2 v1.0 | 企业版：SSO/RBAC、审计签名、合规报告、看板、私有部署、领域包 | ⬜ 未开始 | 见 §2.3 长期规划 |

> 结论：**PRD 原定的 MVP/V1 范围已基本交付**。接下来不是继续堆功能，而是「生产化 + 提准 + 建壁垒」。

---

## 2. 下一步：分三档（近期 / 中期 / 长期）

### 2.1 近期（0–4 周）— 推广到生产 PR 前必须做

1. **PatchGate 独立仓库落地（ADR-017 / ADR-018 / ADR-020 已定，不合并进 CFD）**：① ✅ 已创建并推送 `kusajin/PatchGate`、MIT 许可、独立 CI 全绿、版本 `0.1.0`、npm 包结构就绪（publish 待凭据）；② ✅ CFD 历史验证 PR #1/#2 关闭不合并（ADR-020），PR #5 属 CFD 自身 CI 修复、独立处置；③ 未来 CFD 若需接入门禁，改为引用独立仓库发布物（npm / composite action），不再 vendoring。
2. **补全 scoped 测试覆盖**：`tests.selection` 已落地 `mapping`（路径→命令映射）与 `auto`（模块标记+测试类推断）两种动态选测，未覆盖文件 fail-closed；见 `examples/policy.dynamic-selection.yml` 与 `examples/policy.auto-selection.yml`。**进展（已完成）**：CFD 配置（`auto` 选测 + workflow `repo: backend` + 同步后的 vendored `tools/patchgate/`）已推送 `kusajin/CFD` 分支 `patchgate-pr-gate`（commit `63351d35` + `9a258ce2`）——PR #2 run `52742020657` PASS exit 0（`fallback` 路径，真实 Maven 23 用例）；探针 PR #4（改 `cfd-common-core` + `payment-service` 两个业务模块，验证后已关闭未合并、分支已删）run `52741443866` PASS exit 0：远端 auto 选出 3 条命令（`fallback` 23 + `MqNamingTest` 7 + `PaymentRouteScorerTest` 8 = 38 用例、skipped 0，`PatchGate/verify=success`，台账 `mr_id=4`）。首次远端 run `52740530805` 暴露 fresh runner 缺同仓 SNAPSHOT 依赖，已在 `cmd_template` 补 `-am` + `-Dsurefire.failIfNoSpecifiedTests=false` 并从 `forbidden_test_cmd_flags` 移除 `-am`。本地另验证无匹配 `*Test` → `-Dtest=*` 23 用例 PASS、根模块 `fallback_cmd` PASS、`checkstyle.xml` → `FORBIDDEN_PATH` exit 7。**待办**：无（后续真实业务 PR 走门禁时可再复核）。
3. **确定 findings 来源**：✅ 已完成（2026-12-31，ADR-019）——`patchgate findings check|to-manifest` 统一校验并归一化 SARIF 2.1.0 / Semgrep / Gitleaks / Trivy / OSV 原生输出与 PatchGate manifest，产出可直接作为 `--findings` 的规范清单；空发现/坏 JSON/越界路径 fail-closed，Gitleaks 明文密钥在入口即丢弃；配合 `policy.scanners[]` 预设形成完整来源链路。**待办**：在真实生产 PR 选定具体权威扫描器并采集首批评分数据。
4. **多日真实 MR 数据观测**：观测工具链已落地（`--mr` 注入、按日趋势、拦截率/抑制率/人工误报率、`ledger label`、`ledger observe`）；流程见 `docs/MR-台账观测流程.md`。**进展（2027-01-01）**：CFD 真实仓首次接入完成（PR #6 四轮远端验证：基础设施错 → 存量债 → 合并编译错误 → 只剩真实债；`tests PASS` 43 条 auto 选测命令），台账已积累首条真实 MR 记录（mr_id=6）；门禁配置待移植 CFD main 后持续积累 ≥20 MR / ≥7 天。
5. **多模型交叉验证**（PRD V1 遗留）：工具链已落地（`patchgate cross` + `policy.models` 约束：多 fixer 隔离生成 → 同一确定性门禁验收 → 独立 verifier 只可否决、fail-closed → 补丁共识与置信度矩阵；见 `docs/多模型交叉验证.md` 与 `examples/cross-spec.yml`）。**待在真实目标仓配置实际模型 runner 采集跨模型效果数据**（当前工作区无真实多模型 API 调用记录）。

### 2.2 中期（1–3 个月）— 提升价值与可靠性

6. **更大规模真实缺陷基准（20–30 个）**：当前 A/B 仅 3 缺陷 × 3 变体，受历史构建/依赖环境阻塞；修复环境后建立可复现的大样本基准（PatchBench 雏形）。
7. **Ed25519 非对称签名**：✅ 已完成（2026-12-31，`patchgate ledger keygen` + `PATCHGATE_LEDGER_PRIVKEY` + `verify --public-key/--pubkey-env`，兼容既有 HMAC 链；见 ADR-014）。
8. **变更影响分析（调用图 / 数据流 / 跨服务契约 diff）**：基于调用图与数据流精确定位受影响接口与测试；`tests.selection` 的动态选测（路径→模块/测试类映射）已落地并远端验证，但尚无调用图级影响分析（PRD §26.1）。
9. **变异测试反假测试**：✅ 轻量跨语言基线已完成（2026-12-31，`tests.mutation` + `src/patchgate/mutation.js`：仅变异补丁新增非测试代码行的字符串外语义片段，输出 test effectiveness score，支持 enforce/advisory；`examples/policy.mutation.yml`、`docs/变异测试.md`）。**待办**：在真实目标仓采集存活率数据调优 `min_score`；Java 字节码级 PIT 集成可按 PRD §26.1 后续评估。
10. **可执行业务不变量**：支付不变量写成可执行规格（余额守恒、幂等、状态机），用 property-based / 并发测试验证（PRD §26.1）。
11. **MCP / agent 插件 / pre-commit hook 分发入口**：✅ MCP stdio 服务端已完成（2026-12-31，零依赖 JSON-RPC 2.0，6 个工具：`policy_check`/`brief`/`run`/`diagnose`/`ledger_stats`/`version`；`npm run mcp`、`examples/mcp-config.json`、`docs/MCP-接入.md`；不含任意 `--fix-cmd` 执行入口）。**待办**：在真实 OpenCode/Cursor/Claude Code 客户端配置并采集代理自检使用数据；pre-commit hook 可按需补。
12. **GitLab 真实 runner 验证**：当前 GitLab CI 模板仅本地 YAML 测试，未跑真实 runner。

### 2.3 长期（3 个月+）— 差异化与商业化

13. **证据链 / 合规报告**：每次 AI 变更生成不可抵赖的「变更护照」（模型/prompt/策略哈希、测试/变异结果、审批），映射等保/SOX/PCI-DSS（PRD §26.1）。
14. **闭环学习与数据飞轮**：漏报/事故自动沉淀为红测试/规则进 pack；记录 accepted/rejected patch 语料；发布 PatchBench 基准与行业报告（PRD §26.1，长期核心）。
15. **GUI / Web 控制台 / IDE 插件**：按 PRD §19 路线图，PR 评论已是轻 GUI；后续 React+Vite（桌面 Tauri 壳），不早期引入 Electron。
16. **内置扫描器二进制打包**：当前外部扫描器依赖 runner 预装；打包后可离线/私有部署。
17. **企业版（PRD V2）**：SSO/RBAC、审计日志签名、合规报告、看板、私有部署、领域包扩展。
18. **正式 TypeScript 迁移**：待维护者数量、SDK 发布、代码规模或 GUI/IDE 需求出现再评估（当前 Node 纯 JS + 可选 JSDoc/`@ts-check`）。

---

## 3. 优先级判断（PRD §26.3 小团队优先做哪三件）

PRD 给出的「最硬的技术差异」三件事，仍适用：

1. **变异测试 + 红→绿 + 可执行不变量**：把「测试绿」升级为「测试有效 + 业务不变量成立」，最能压假绿率。
2. **变更影响分析 + 跨服务契约 diff**：支付系统是 Spring Cloud 多服务，单模块测试绿不代表链路安全。
3. **证据链 + 合规报告模板（等保/SOX/PCI-DSS）**：把产品从「工具」升级为「可交给审计的证据系统」，打开金融合规预算。

> 其余（MCP 分发、PatchBench 基准、闭环学习）在 MVP 跑通后并行推进；**不要一次全做，选 2 个做深**。

---

## 4. 长期壁垒分层（PRD §26.2）

| 类型 | 内容 | 能撑多久 |
| --- | --- | --- |
| 短期（功能/工程） | 红→绿回放、防乱改检查、变异测试、影响分析、证据链 | 6–18 个月，会被平台补齐 |
| 中期（集成/标准） | MCP/agent 插件分发、报告 schema 事实标准、国内 SAST/DevOps/审计集成、合规模板 | 1–3 年，取决于生态执行 |
| 长期（数据/信任） | 脱敏失败模式库、有效测试模板库、PatchBench 基准、客户审计历史与流程嵌入、行业认证/设计伙伴 | 3 年+，最难复制 |

> 核心判断：单个功能点都会被抄（尤其大厂）。能拉大差距的是「**更深的验证能力 + 数据资产 + 标准/证据 + 分发入口 + 闭环学习**」；技术特性只能买 6–12 个月时间，长期壁垒靠数据与流程嵌入。

---

## 5. 当前明确「不做」的事（防 scope creep）

- 不自研扫描引擎、不做 AI 编码、不做部署/运维回滚、不做运行时防护（PRD §7 范围外）。
- 不在 MVP 阶段先写 GUI 再补核心（PRD §19.6）。
- 不把业务逻辑写进 CLI/GUI 适配层（PRD §19.6）。
- 不用解析人读文本驱动 GUI（必须走 JSON/事件流）。
- 不做「一键自动批准」绕过人审。

---

## 6. 开放问题（PRD §16）

**已决策（ADR-020，2026-12-31；参照来源见 `DECISIONS.md` ADR-020）**：

1. ✅ 分发与商业化：**MIT + npm 主分发 `@kusajin/patchgate` + `npx -y @kusajin/patchgate`**；暂不拆 open-core 企业版，付费边界预留给托管证据历史、SSO、组织策略、合规报告与审计日志（参照 Prowler / Semgrep / Gitleaks / Open Core Ventures）。
2. ✅ 内置 scan 边界：长期纯适配器，内置 `scan` 仅作零配置 bootstrap，生产判定走外部 SARIF（ADR-019）。
3. ✅ 红→绿回放：由门禁在隔离 worktree 上复算（SWE-bench fail-to-pass / pass-to-pass 模式），不依赖 AI 自报 RED 证据；✅ 双向门禁自检已含（红→绿回放 + 变异测试 + 编译失败不算有效红，ADR-021）。
4. ✅ 测试命令安全边界：policy 白名单/禁改测试 → 生产独立 CI job 且无长期 secret → Linux 可选 `bwrap`/gVisor；Windows/macOS 明确为降级模式，不宣称容器级隔离（容器共享内核不是安全边界）。
5. ✅ 品牌/仓库关系：独立仓库 `kusajin/PatchGate`（ADR-017），保留 galamoth 来源署名，单向同步（PatchGate 为主、galamoth 按需 cherry-pick）。
6. ✅ 版本号：`0.1.0`（SemVer 2.0.0，命令/flag/退出码/报告 schema 冻结后发 `1.0.0`）；CFD 历史 PR #1/#2 关闭不合并，PR #5 独立处置。

**延迟决策（等真实 MR 台账数据后再定，避免过早锁定）**：是否发布 npm 后的 open-core 企业版拆分、Windows runner matrix 优先级、SLSA/in-toto 证据格式与正式定价。

---

## 7. 与 PRD 的关系

- 本文件是**面向执行的统一视图**，不替代 PRD。
- 阶段划分与壁垒分析源自 PRD §7 / §14 / §19 / §26 / §27；当本文件与 PRD 冲突时，以本文件的「实际状态」为准（PRD 部分内容写于 MVP 之前，已被实际进度超越，如 §18 建议 TS 而实际采用 Node 纯 JS）。

---

## 8. 2027-01-01 增补：六层判定缺口已补齐（ADR-021）

- **L3/L5 核心缺口已落地**：CI-05 公共契约（`contract.js` + 双 worktree 签名 diff）、CI-10 安全不变量（`invariants`）、CI-11 反规避（`anti_evasion` 复扫 + 启发式）、CI-12 行为副作用（REVIEW 级）、CI-14 symlink/超大文件、CI-02 default_deny、CI-03 max_hunks。
- **L6 人审开关**：`human_review.mode: auto|required|on_risk` + exit 9 REVIEW + `patchgate review approve/reject` 台账留痕；CI composite action 对 exit 9 放行并标注。
- **延迟项**：CI-13 JaCoCo 覆盖度（需真实目标仓数据）；bench 双向门禁自检的"空补丁必败"显式探针（当前由红→绿回放 + 变异测试覆盖主要面）。
- **对外表述约束**：L1–L6 是内部模型，不是业界标准；达标水平用 OWASP ASVS 5.0 / SAMM / DSOVS / SLSA 语言（见 PRD §20.0 与 ADR-021）。
