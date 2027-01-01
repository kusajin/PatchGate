# PRD：PatchGate —— AI 改码独立验收门（工作名）

| 项 | 内容 |
|---|---|
| 文档版本 | v0.1（草案，待评审） |
| 日期 | 2026-12-28 |
| 产品代号 | PatchGate（基于 galamoth v0.2.26 演进） |
| 关联文档 | `docs/CFD-审计修复闭环_总汇与操作流程.md`（现状、雷A/B/C、价值评估 §14–§16） |
| 目标读者 | 产品/研发/安全/合规评审人 |

> **实现状态注记（2026-12-30）**：本文是 MVP 前的设计草案；实际落地状态以 `PROGRESS.md`、`ROADMAP.md`、`DECISIONS.md` 为准。已知与实现不一致处：
> - §18 / §20.5 建议 MVP 用 TypeScript，实际按 ADR-001 采用 **Node 纯 JS**（零依赖、Node ≥ 18），TS 迁移延后。
> - §22 示例 `forbidden_paths` 中的 `**/*.lock` 已收紧为具体锁文件名，避免误伤 `rules/_meta/rules.lock`（见 ADR-005 与 QUICKSTART 常见坑 2）。
> - §22.9 清单前 6 项已落地；第 7 项「CFD payment-service 真实 High 闭环」以 CFD 生产缺陷（tenant-leak / MqNaming）与 3 缺陷 × 3 变体 A/B 验证替代，payment-service 单独闭环待确认。
> - 外部扫描器预设、SARIF 适配、advisory/suppressions、`targets.mode: diff`、提准闭环与 A/B 基准均已落地，详见 `PROGRESS.md`。

---

## 1. 背景与问题

AI 编码代理（OpenCode、Claude Code、Cursor、Copilot、Aider 等）已进入日常研发，安全修复和业务修复开始交给 AI 完成。但"让 AI 改代码"存在三类高频失败：

1. **假修**：AI 声称已修复，实际漏洞仍在，或只改表面（吞异常、放宽校验、注释检查）。
2. **改坏**：引入回归；或改测试/删测试/加 `@Disabled`/弱化断言来"凑绿"。
3. **无证据**：谁改的、哪个模型、目标是什么、跑了哪些测试、为什么允许合并——无法向审计交代。

现有工具的缺口：

| 工具类别 | 代表 | 强项 | 缺口 |
|---|---|---|---|
| SAST / SCA / Secrets | Semgrep、CodeQL、Snyk、Checkmarx、Fortify、SonarQube、Gitleaks、Trivy | "找"得准、规则多、合规报告 | 不验证任意 AI 补丁；输出告警/建议，修得对不对靠人/CI；支付业务逻辑基本无感 |
| AI 自动修复 | GitHub Copilot Autofix、Snyk Agent Fix、Semgrep Autofix/Assistant、Veracode Fix、Corgea、Pixee | 生成修复建议/PR | 验证的是自家规则命中；"AI 说修好了"不可信；无本地自动回滚 |
| AI 代码审查 | Qodo Merge、CodeRabbit、Greptile | 跨文件审查、PR 评论 | 只有评论/建议，无强制验收门，无回滚 |
| 商业 ASPM / 代码平台 | GitHub Code Security、GitLab Ultimate、Checkmarx One | PR 门禁、required checks、看板 | 绑定平台；不按单条 finding 语义验收；无工作区级自动回滚；无支付领域规则 |
| 自建 CI 脚本 | 各团队脚本 | 灵活 | 不可复用、无统一报告/台账、易假绿（`--no-test`、跳过测试） |

**结论**：市场缺一个**模型无关、repo-local、按 finding 语义独立验收、带自动回滚与审计证据**的"AI 改码门禁"。

---

## 2. 产品定位与价值主张

**一句话**：不信任 AI 的修改，只信任验证结果。

**产品定义**：PatchGate 接收任意 AI 代理产出的补丁（diff / commit / PR），在隔离环境中执行：

```
目标 finding 在复扫中消失/不再阻断
  + 配置的测试真实执行且通过（防跳过/防弱化）
  + 未引入新的高危 finding
  + 未触碰禁止改动的路径（pom/测试/CI 等）
  + 策略要求的其他检查通过
→ 全部满足：保留补丁（PASS）
→ 任一不满足：回滚到补丁前（FAIL），输出失败原因
→ 全程生成可审计报告
```

**三不**：不做扫描引擎（用适配器接 OSS/商业 SAST）；不做 AI 编码代理（接任意代理）；不做运行时防护/DAST。

**核心价值**：
- 对研发：把"AI 改码"从不可信自动修改变成受控变更，敢用 AI 修资金/安全代码。
- 对安全/平台：统一门禁、可度量、可复用，不绑定某个 AI 工具或 SAST 厂商。
- 对合规/审计：每次 AI 修改都有目标、证据、测试结果、裁决、回滚记录与责任人。

---

## 3. 目标与非目标

### 3.1 目标（MVP 阶段）

| # | 目标 | 衡量 |
|---|---|---|
| G1 | 任意 AI 代理产出的补丁可被独立验收 | 支持 diff/commit/PR 输入；不绑定 OpenCode |
| G2 | 目标级复扫 + 测试真绿双闸 | 目标来自 manifest/SARIF；空目标/无效目标必须报错，不判 RESOLVED |
| G3 | 不达标自动回滚，绝不留下半修状态 | 失败后工作区/隔离目录恢复干净；退出码明确 |
| G4 | 审计报告可追溯 | JSON + Markdown；含补丁哈希、模型、目标、前后 finding、测试、裁决、回滚、操作人 |
| G5 | 策略即代码，可接入 CI | `policy.yml` 驱动；GitHub Action / GitLab CI 模板 |
| G6 | 支付/金融领域包 v0 可落地 | 5 类逻辑 bug 的检查清单、提示词模板、红→绿测试模板、人审清单 |

### 3.2 非目标（明确不做）

- NG1 不自研通用 SAST 规则引擎/漏洞库（用适配器接 Semgrep/CodeQL/Gitleaks/Trivy/OSV 及现有 galamoth scan）。
- NG2 不做 AI 编码代理/编辑器（不替代 OpenCode/Cursor/Copilot 等）。
- NG3 不做自动部署、运行时防护、DAST（可集成，不自建）。
- NG4 不承诺"证明代码正确/无漏洞"——只证明"在策略定义的检查范围内通过"。
- NG5 MVP 不做多语言全覆盖；先 Java + Maven（CFD 场景），后续插件化扩展。
- NG6 MVP 不做云端 SaaS 平台；先 CLI + CI 组件，私有化优先。

---

## 4. 目标用户与画像

| 角色 | 诉求 | 痛点 | 成功标准 |
|---|---|---|---|
| 支付/金融研发负责人 | 敢让 AI 改资金相关代码；不引入回归 | 怕 AI 假修/改坏；人审耗时；无法量化 | 每周有可合并的 AI 修复；回滚可控；人审时间下降 |
| AppSec / 安全工程师 | 修复闭环可验证、可度量 | 告警多、修复靠催；无法证明修好了 | 目标 finding 真消失；无新增高危；报告可查 |
| 平台工程 / DevEx | 统一门禁、接入 CI、不锁定工具 | 各团队脚本割裂；AI 工具多样 | 一条命令/一个 Action 接入；模型/代理无关 |
| 合规 / 内审 | AI 改码有留痕、可追责 | 无法解释"为什么允许合并" | 审计报告含模型、目标、测试、裁决、回滚、审批 |

---

## 5. 用户场景（Jobs to be Done）

**S1｜SAST 告警的 AI 修复验收**
安全平台扫出高危（如 SQL 拼接/密钥），研发让 AI 代理修复并提交补丁。PatchGate 校验目标 finding 消失、测试通过、无新增高危、未改测试/pom，通过才允许合并；否则回滚并给出失败原因。

**S2｜支付 5 类逻辑 bug 修复**
IDOR、余额竞态、支付回调（验签/金额重算/重放）、JWT alg 未校验、请求值拼 SQL。AI 按领域包规则修复并补 JUnit（旧代码红→新代码绿）；PatchGate 独立复扫 + 跑测试 + 检查测试未弱化，通过才保留。

**S3｜合规审计追溯**
审计问："上周这笔支付回调修复是谁改的？哪个模型？验证了什么？" 从报告/台账直接导出：补丁哈希、模型、目标 finding、前后扫描结果、测试摘要、裁决、回滚记录、审批人。

**S4｜多代理统一门禁**
团队同时用 OpenCode、Cursor、Copilot 产出的补丁；PatchGate 不区分来源，统一按策略验收，避免"每个工具一套流程"。

---

## 6. 竞品与差异化

| 能力 | 商业 SAST / 平台 | AI 修复/审查工具 | CI 自建脚本 | **PatchGate** |
|---|---|---|---|---|
| 找漏洞 | ✅ 强 | 弱/无 | 依赖外部 | 不自研，适配器接入 |
| 生成修复 | 部分（Autofix/Fix） | ✅ 强 | 无 | 不生成，接任意代理 |
| 按单条 finding 语义独立验收 | ❌（验自家规则） | ❌ | 手工 | ✅ 目标来自 manifest/SARIF，补丁前必须存在（防假绿） |
| 测试真绿 + 防跳过/弱化 | 部分 | ❌ | 手工 | ✅ 策略化检测（@Disabled/删测试/弱断言/跳过） |
| 不达标自动回滚 | ❌（PR revert 靠人） | ❌ | 手工 | ✅ 隔离 worktree + 自动 reset |
| 模型/工具无关 | ❌ 平台绑定 | 各自绑定 | 自建 | ✅ 任意 patch |
| 支付业务逻辑包 | ❌ | 部分（通用审查） | 无 | ✅ 领域包（5 类 + 测试模板） |
| 审计证据链 | ✅ 合规报告 | 弱 | 无 | ✅ 报告 + 台账 + 可选签名 |
| 本地/离线私有化 | 部分 | 部分 | ✅ | ✅ 默认本地 |

**差异化总结**：不拼"找"和"改"，拼"**独立验收 + 自动回滚 + 领域规则 + 审计证据**"的信任层。

---

## 7. 范围与版本规划

| 阶段 | 周期（估） | 交付 | 退出条件 |
|---|---|---|---|
| **Phase 0 前置** | 2–3 周 | 修 galamoth runner 雷B（测试命令 `-am`）/雷C（改完不提交→G0 26、失败不回滚、成功不提交）；CFD 试点 5–10 个真实修复 | 至少 1 个真实 High 走通"红→改→verify PASS→人审"；拿到 PASS 率/回滚率/人审耗时基线 |
| **MVP v0.1** | 4–6 周 | CLI `patchgate run`；隔离 worktree；策略 `policy.yml`；目标级复扫（galamoth scan + SARIF 导入）；测试执行与基础防假绿；自动回滚；JSON/MD 报告；GitHub Action / GitLab CI 模板；支付包 v0 | 3 个内部仓库/团队试用；单补丁验收 < 5 分钟（不含测试时长） |
| **V1 v0.2** | 8–12 周 | 多扫描器适配（Semgrep/Gitleaks/Trivy/OSV）；PR 评论；台账 JSONL/基线；多模型交叉（fixer/verifier 分离）；策略包机制；失败反馈轮次控制 | 假绿率（抽样人审）< 5%；2 个设计伙伴付费试点 |
| **V2 v1.0** | 后续 | 企业版：SSO/RBAC、审计日志签名、合规报告（等保/SOX/PCI-DSS 证据映射）、看板、私有部署/支持；领域包扩展 | 3+ 付费团队；续费/扩容 |

**范围外**：自研扫描引擎、AI 编码、部署/运维回滚、运行时防护、SaaS 多租户（V2 再评估）。

---

## 8. 功能需求

> 优先级：P0=MVP 必须；P1=V1；P2=V2。每条均给出验收标准（AC）。

### FR-01 补丁接入与隔离执行（P0）
- 输入：`--patch <diff>`、`--commit <sha>`、`--pr <id>`（V1 完整）。
- 在**隔离 worktree/临时克隆**中应用补丁；原始工作区不被修改；失败/结束自动清理（`--keep-worktree` 可调试保留）。
- 补丁冲突、基线 commit 不存在 → 明确错误码，不进入验收。
- **AC**：应用失败返回 `PATCH_FAILED`；原始仓库 `git status` 不因 gate 运行产生源码改动；隔离目录退出即清理。

### FR-02 目标 finding 与适配（P0）
- 支持输入：`--findings <sarif|json>`、`--targets "ruleId@file,..."`、`--manifest <bundle manifest>`；SARIF 2.1.0 解析（Semgrep/CodeQL 等）。
- **强制防假绿**：目标必须来自输入 manifest/SARIF；**空目标拒绝运行**；**补丁前扫描必须能命中该目标**（否则 `INVALID_TARGET`，不判 RESOLVED——修正现有 verify 的假绿语义）。
- 目标匹配：`ruleId@file`（basename/后缀匹配，忽略行号漂移）；记录匹配到的 finding 快照（行号/证据/处置）。
- **AC**：目标不存在/写错 → 非 0 退出且报告说明；空目标 → 拒绝；目标存在且补丁后消失 → `RESOLVED`。

### FR-03 目标级复扫（P0）
- 补丁前后使用**同一套扫描器/配置/规则**（默认 galamoth scan；V1 支持 Semgrep/Gitleaks/Trivy/OSV 适配器与 SARIF 对比）。
- 判定：① 目标不再阻断/消失；② 无新增 High/Critical；③ 同规则同文件计数不增加（策略可配阈值）；④ 无回归（基线/台账口径）。
- 输出：前后 finding diff（新增/消失/仍存在）。
- **AC**：新增 1 条 High → `POLICY_VIOLATION`；目标仍阻断 → `TARGET_STILL_PRESENT`；无新增且目标消失 → 通过该关。

### FR-04 测试执行与防假绿（P0）
- 按策略执行测试命令（模块级，禁止 `-am` 等会带入无关模块失败的默认写法；命令由 `policy.yml` 显式给出）；超时、并发、资源限制可配。
- **防假绿检查**：
  - 测试命令未找到/超时 → `ENV_UNAVAILABLE`（不判 PASS）；
  - 策略要求测试时**不提供 `--no-test`**（硬性）；
  - 检测补丁中是否出现：`@Disabled`/`@Ignore`/`assumeTrue(false)`/`skip`、删除或重命名测试文件、删减断言、放宽校验、吞异常；
  - 领域包要求时，校验新增/修改的测试在**补丁前代码上为红**（可由 gate 在隔离环境回放：旧代码 + 新测试 → 期望失败；或人工/工具提供 RED 证据）；
  - 记录 `Tests run/Failures/Errors/Skipped` 摘要。
- **AC**：测试失败 → `TEST_FAILED`；检测到禁用/删除测试 → `POLICY_VIOLATION`；测试命令缺失 → `ENV_UNAVAILABLE`；无测试且策略要求 → `POLICY_VIOLATION`。

### FR-05 裁决与回滚（P0）
- PASS：保留补丁（本地模式：提交/保留分支；PR 模式：标记通过），记录保留动作。
- FAIL：隔离模式直接销毁 worktree；就地模式 `git reset --hard <pre>`（或策略指定 `soft`，但必须保证下次运行前树干净）；回滚失败 → `ROLLBACK_FAILED` 且不得报 PASS。
- 永不留下"半修"状态；禁止 `--no-test` 绕过。
- **AC**：任意 FAIL 路径后源码恢复补丁前状态；报告记录回滚动作与结果；回滚失败非 0 退出并告警。

### FR-06 策略即代码（P0）
- `policy.yml` 示例：
```yaml
version: 1
targets:
  source: manifest            # manifest | sarif | ids
  require_preexisting: true   # 补丁前必须命中，防假绿
scanners:
  - id: galamoth-scan
    config: {}
  # V1: semgrep / gitleaks / trivy / osv
tests:
  required: true
  cmd: "mvn -q -B -o -pl cfd-services/payment-service test -Dtest=!*IntegrationTest,!*IT,!*ContainerTest -DfailIfNoTests=false"
  timeout_min: 15
  forbid_skipped: true
  detect_weakened_tests: true
  forbid_modify_existing_tests: true
forbidden_paths:
  - "**/pom.xml"
  - "**/db/migration/**"
  - ".github/**"
thresholds:
  max_new_critical: 0
  max_new_high: 0
rollback:
  mode: auto                  # auto | soft | hard
models:
  require_strong_verifier: true   # V1
  fixer_allowlist: []
pack: payment-v0
```
- 策略校验：未知字段/非法组合直接拒绝运行；策略文件哈希写入报告。
- **AC**：修改阈值/测试命令/禁止路径立即生效；策略错误返回 `INVALID_INPUT`。

### FR-07 审计报告（P0）
- JSON + Markdown 双格式；写入指定路径并作为 CI artifact；字段：
  - run_id、时间、操作人、策略哈希、pack 版本
  - base commit、patch 哈希、变更文件列表
  - 模型/代理信息（如提供）、目标 finding 列表及来源
  - 补丁前/后扫描结果摘要与 diff（新增/消失/仍存在）
  - 测试命令、退出码、Tests run/Failures/Errors/Skipped、耗时
  - 防假绿检查结果（禁用测试/弱化/删除/禁止路径）
  - 裁决（PASS/FAIL）、原因码、回滚动作与结果
- **AC**：报告字段完整可机读；同一输入重跑结论一致（测试本身确定性除外）；不含明文密钥（沿用脱敏规则）。

### FR-08 CI/CD 集成（P0）
- GitHub Action（composite）与 GitLab CI 模板；通用 CLI 可在任意 CI 调用。
- PR 模式：读取 PR diff 与 findings，运行 gate，PR 评论摘要（通过/失败原因/报告链接），设置 commit status；**fail-closed**（gate 自身异常按失败处理）。
- **AC**：示例仓库一条 workflow 接入；失败时 PR 检查为红；报告可下载。

### FR-09 多代理/多模型支持（P1）
- 接受任意来源 patch（OpenCode/Cursor/Copilot/Claude Code/Aider/人工）；可选记录模型 ID。
- 策略支持"fixer 与 verifier 模型分离"（交叉验证）；gate 本身不调用模型即可完成基础验收（确定性优先）。
- **AC**：同一补丁不同来源不改变验收逻辑；模型信息缺失不阻断基础模式。

### FR-10 支付/金融领域包 v0（P0）
- 5 类逻辑 bug 的：审计检查清单、提示词模板、红→绿测试模板、人审清单：
  1. IDOR（越权：过滤条件来自认证上下文）
  2. 余额竞态（原子 `update ... where balance >= ?`；并发测试）
  3. 支付回调（验签、从 DB 重算金额、幂等/重放保护）
  4. JWT alg 未校验（alg 白名单；alg=none 测试）
  5. 请求值拼 SQL（参数化绑定；注入测试）
- Pack 清单与版本化；`policy.yml` 通过 `pack` 引用。
- **AC**：每类至少有 1 个示例测试模板与 1 份人审检查项；pack 可被 gate 识别并写入报告。

### FR-11 人审协作（P1）
- 报告给出风险摘要（高风险文件：pom、测试、鉴权/支付核心文件）、必查项清单；记录人工 approve/reject 与原因（PR 评论或本地命令）。
- **AC**：策略可要求 `human_approval: required`；未批准不得最终合并（PR 模式）。

### FR-12 失败反馈与轮次控制（P1）
- FAIL 时输出结构化反馈（仍阻断目标、失败测试、策略违规项）供下一轮 AI 修复使用；支持 `--max-rounds`，同一目标连续 N 轮失败即停并升级人工。
- **AC**：反馈可直接作为下一轮 agent 输入；达到上限停止并输出汇总。

### FR-13 台账与基线（P1）
- 追加式 JSONL 运行台账（run 记录、裁决、回滚）；复用/兼容 galamoth decisions/baseline 语义（豁免需 reason/ttl/actor）。
- **AC**：可按目标/时间/模型检索历史；台账不被单次失败运行破坏。

### FR-14 审计日志防篡改（P2）
- 哈希链或签名（组织密钥）；导出合规报告（等保/SOX/PCI-DSS 证据映射模板）。

### FR-15 度量看板（P2）
- 统计：gate 运行数、PASS 率、回滚率、假绿抽样、人审耗时、按 pack/团队分布。

---

## 9. 关键流程

```
┌─ 输入 ─────────────────────────────────────────────┐
│ patch(diff/commit/PR) + findings(SARIF/manifest)   │
│ + policy.yml + test cmd                            │
└───────────────┬────────────────────────────────────┘
                ▼
┌─ 1. 预检 ──────────────────────────────────────────┐
│ 校验 policy；校验 targets 非空；读取 findings；      │
│ 创建隔离 worktree；记录 base commit                  │
└───────────────┬────────────────────────────────────┘
                ▼
┌─ 2. 补丁前扫描 ────────────────────────────────────┐
│ 同配置扫描 → 确认目标存在且阻断（否则 INVALID_TARGET）│
└───────────────┬────────────────────────────────────┘
                ▼
┌─ 3. 应用补丁 + 策略检查 ───────────────────────────┐
│ 应用 diff（冲突→PATCH_FAILED）                      │
│ 禁止路径/测试弱化/@Disabled/删测试 检查              │
└───────────────┬────────────────────────────────────┘
                ▼
┌─ 4. 补丁后扫描 ────────────────────────────────────┐
│ 同配置复扫 → 目标消失？无新增 High/Critical？        │
└───────────────┬────────────────────────────────────┘
                ▼
┌─ 5. 测试 ──────────────────────────────────────────┐
│ 跑 policy 指定测试命令（超时/跳过检测/计数）         │
│ 领域包：红→绿验证（旧代码+新测试应失败）             │
└───────────────┬────────────────────────────────────┘
                ▼
┌─ 6. 裁决 ──────────────────────────────────────────┐
│ 全过 → PASS：保留补丁                               │
│ 任一失败 → FAIL：回滚（销毁 worktree / reset --hard）│
│ 回滚失败 → ROLLBACK_FAILED（非 0，告警）            │
└───────────────┬────────────────────────────────────┘
                ▼
┌─ 7. 报告与台账 ────────────────────────────────────┐
│ report.json / report.md / ledger.jsonl / CI artifact│
└────────────────────────────────────────────────────┘
```

---

## 10. 接口与配置

### 10.1 CLI（草案）

```bash
# 本地验收一个补丁（隔离 worktree）
patchgate run \
  --patch fix.diff \
  --findings findings.sarif \
  --policy patchgate.yml \
  --report out/report.json

# 验收一个 PR（V1）
patchgate run --pr 123 --policy patchgate.yml

# 校验策略
patchgate policy check patchgate.yml

# 查看台账/导出审计（V1）
patchgate ledger list --target "sqli-concat@UserDao.java"
```

### 10.2 退出码（草案）

| 码 | 含义 |
|---|---|
| 0 | PASS（目标消失 + 测试绿 + 无新增高危 + 无策略违规，已保留补丁） |
| 1 | TARGET_STILL_PRESENT（目标仍阻断） |
| 2 | ENV_UNAVAILABLE（测试环境/命令不可用，CI 可重试） |
| 3 | INVALID_INPUT（策略/参数/输入错误） |
| 4 | TEST_FAILED（测试未通过） |
| 5 | INVALID_TARGET（空目标，或补丁前未命中目标） |
| 6 | PATCH_FAILED（补丁无法应用） |
| 7 | POLICY_VIOLATION（新增高危/禁止路径/测试弱化/跳过测试等） |
| 8 | ROLLBACK_FAILED（回滚失败，需人工介入） |

### 10.3 报告 JSON（字段示例）

```json
{
  "version": "1",
  "run_id": "20261228-223000-abc123",
  "started_at": "2026-12-28T22:30:00+08:00",
  "operator": "alice",
  "policy_sha256": "…",
  "pack": "payment-v0",
  "base_commit": "…",
  "patch_sha256": "…",
  "changed_files": ["cfd-services/payment-service/src/main/java/.../PayService.java"],
  "models": { "fixer": "opencode/sonnet", "verifier": null },
  "targets": [{ "id": "sqli-concat@UserDao.java", "pre": "blocking", "post": "resolved" }],
  "scans": { "before": { "high": 3, "critical": 0 }, "after": { "high": 2, "critical": 0 }, "new_high": [] },
  "tests": { "cmd": "mvn -q -B -o -pl ... test", "exit_code": 0, "run": 12, "failures": 0, "errors": 0, "skipped": 0, "red_green_verified": true },
  "policy_checks": { "forbidden_paths_touched": [], "disabled_tests_added": [], "tests_deleted": [], "assertions_weakened": [] },
  "verdict": "PASS",
  "reason_code": 0,
  "rollback": "not-needed"
}
```

---

## 11. 非功能需求

| 类别 | 要求 |
|---|---|
| 安全/隐私 | 默认本地/私有部署，无遥测；源码与测试结果不出内网（SaaS 仅 V2 可选）；报告脱敏（密钥指纹化）；隔离 worktree/容器执行；禁止运行被验仓库的 hooks；测试命令 allowlist 或由策略显式声明 |
| 提示注入 | 仓库内容/diff 只作为数据，不作为指令；AI 相关能力不参与裁决；裁决只由确定性检查（扫描 diff + 测试退出码 + 策略规则）产生 |
| 可靠性 | fail-closed；不留下半修状态；同一输入报告可复现；回滚失败必须显式非 0 并告警 |
| 性能 | 单补丁门禁开销（不含测试）< 30 秒；隔离 worktree 复用/并行（V1）；支持 monorepo 子模块 |
| 兼容性 | Windows/Linux/macOS；Node ≥ 18（或单二进制）；Git；Java/Maven 优先，后续插件化 |
| 可扩展 | 扫描器适配器接口、pack 插件接口、报告 schema 版本化 |
| 可审计 | 报告/台账 append-only；可选哈希链/签名（V1/V2）；时间、操作人、策略哈希、模型信息 |
| 合规 | V1+ 提供等保/SOX/PCI-DSS 证据映射模板；审计导出 |

### 11.1 跨语言与业务场景切换（现状 vs 目标）

**结论**：引擎的"治理/验收层"是语言与场景无关的；但**检测规则、builtin 自动修、agent prompt、runner 目前是 Java/Spring + CFD 支付专用**，换语言/换场景需要适配，不是开箱即用。

| 层 | 是否语言/场景无关 | 现状（galamoth v0.2.26） | PatchGate 目标 |
|---|---|---|---|
| findings 模型 / 7 类归宿 / decisions / suppress / baseline / 报告 / 退出码 | ✅ 无关 | 已通用 | 直接复用 |
| `verify` 裁决逻辑（复扫 + 测试命令 + 目标 ids） | ✅ 基本无关 | 测试命令可 `--test-cmd` 任意指定；自动探测 Maven/Gradle/Go/Cargo/npm | 加防假绿（目标补丁前必须存在、禁跳过测试） |
| `apply` 候选提交 + 回滚 | ✅ 无关 | 已通用（git 语义） | 隔离 worktree + 策略化回滚 |
| 通用启发式增强（高熵密钥/拼接 sink/日志注入/跨行拼接） | ⚠️ 部分多语言 | 按扩展名覆盖 `java/kt/scala/groovy/ts/js/vue/go/rs/py`；非语言精度的通用模式 | 作为补充；主力交给外部扫描器适配器 |
| 语言规则 | ❌ 仅 Java | `rules/lang/` 只有 `java/`（另有 `_template.json` 模板） | 通过 Semgrep/CodeQL 等适配器覆盖多语言，不逐个自研规则 |
| CVE 依赖解析 | ✅ 多生态 | 支持 Maven/Gradle/npm/pip/Go 清单 | 交给 Trivy/OSV 适配器 |
| 测试索引（test-backed 判定） | ❌ 仅 JVM 系 | 仅匹配 `*Test.java|kt|scala|groovy` | 各语言 pack 定义测试命名/断言约定 |
| builtin 确定性修复 | ❌ 仅 Java | `fixer.js`/`sqlrewrite.js` 按 Java 语法改写（`String`/logger/`PreparedStatement`） | 各语言 pack/外部 fixer；否则只做验收不做修 |
| Agent prompt（5 类逻辑 bug） | ❌ CFD 支付专用 | `agents/cfd-*.md` 写死 CFD 路径、Controller→Service→Mapper、JUnit/Maven、支付 5 类 | 抽成可插拔 **Pack**（领域 + 语言 + 测试约定 + 人审清单） |
| runner（`cfd-ai-fix.ps1`） | ❌ CFD 专用 | `$Repo`/`$Be`/`$Target`/测试命令硬编码 CFD | 泛化为 `patchgate run --policy ...`，场景差异全部进 `policy.yml` + pack |

**业务场景切换现状**：换场景 = 改 agent prompt（漏洞类别/证据链/测试要求）+ 配 rules 或外部扫描器 + 配测试命令 + 改 runner 路径；目前没有配置化的场景/pack 机制（PRD FR-10 的 pack 是 MVP 交付，可插拔 pack 机制在 V1）。
**MVP 策略**：先吃透 Java + Maven + 支付/金融（CFD 试点），用 SARIF 适配器 + `--test-cmd` 兼容其他语言/构建工具；多语言规则和 builtin 修复不自研，靠 pack/适配器扩展。

---

## 12. 成功指标

**北极星指标**：每周经 PatchGate 验收通过并合并的 AI 修复补丁数。

| 指标 | 试点目标（3 个月） | 说明 |
|---|---|---|
| 通过验收的真实修复数 | ≥ 10 个/月 | 人工复核确认是有效修复 |
| 假绿率（抽样人审） | < 5% | 通过但实际未修好/测试无效 |
| 人审耗时 | 下降 ≥ 50% | 对比无门禁时逐行审查 |
| 回滚成功率 | 100% | FAIL 后源码恢复补丁前状态 |
| 单补丁门禁耗时（不含测试） | < 30 秒 | CI 可接受 |
| 采用团队数 | ≥ 3 | 设计伙伴/内部团队 |
| 漏报/误拦记录 | 全部入台账 | 按 §8 流程处理 |

**止损线**：3 个月试点后未达"3 个团队使用 + 真实修复 ≥10 个/月 + 人审耗时降 50%"，则冻结为内部工具，不做商业化重投入。

---

## 13. 风险与应对

| 风险 | 影响 | 应对 |
|---|---|---|
| 平台厂商内建（GitHub/Snyk/Semgrep/Sonar） | 差异化被压缩 | 主打模型无关、repo-local、任意 patch、支付领域包、审计链；开源核心建生态 |
| 测试假绿（弱测试/跳过/排除集成） | 虚假安全感、担责 | 防假绿规则 + 红→绿回放验证 + 抽样人审 + 策略强制；报告声明"已验证范围/未验证项" |
| 扫描能力弱/误报高 | 门禁不可信 | 只做适配器，不拼检测；默认接 Semgrep/Gitleaks/Trivy/OSV；领域包补逻辑类 |
| 多语言/构建适配成本 | 扩展慢 | 先 Java/Maven；插件化；社区贡献适配器 |
| 安全与提示注入 | 代码泄露/被绕过 | 本地隔离、无遥测、禁跑仓库 hooks、测试命令显式声明、裁决确定性 |
| 责任边界 | 客户误以为"证明安全" | 产品文案与报告明确：只证明策略内检查通过；人审为必需环节（可配置强制） |
| 付费意愿不足 | 商业化失败 | 先切金融/支付合规预算；open-core；设计伙伴付费试点；达不到止损线即收缩 |
| LLM 成本 | 使用成本高 | gate 基础验收不调用 LLM；LLM 只用于失败反馈/交叉审查（可选） |

---

## 14. 里程碑与资源（估算）

| 阶段 | 周期 | 主要交付 | 人力（估） |
|---|---|---|---|
| Phase 0 | 2–3 周 | 修 runner 雷B/雷C；CFD 试点跑通 5–10 个修复；基线数据 | 1 后端 + 0.5 测试 |
| MVP v0.1 | 4–6 周 | CLI + 隔离执行 + policy + 报告 + CI 模板 + 支付包 v0 | 2 工程师 + 0.5 安全顾问 |
| V1 v0.2 | 8–12 周 | 多扫描器适配、PR 评论、台账、多模型交叉、pack 机制 | 2–3 工程师 |
| V2 v1.0 | 后续 | 企业版（SSO/RBAC/签名/合规报告/看板） | 3–4 人 + 销售/支持 |

**依赖**：galamoth v0.2.26 核心（verify/apply/dispose/baseline/bundle）；CFD 试点仓库；GitHub/GitLab；Semgrep/Gitleaks/Trivy/OSV（适配器）；OpenCode 等任意 AI 代理（不绑定）。

---

## 15. 商业模式（草案）

- **Open-core**：CLI/验收引擎以 **MIT** 开源（2026-12-31 已决策，ADR-018，`LICENSE`）；企业版收费。
- **企业版**：审计台账/签名、SSO/RBAC、合规报告模板（等保/SOX/PCI-DSS）、策略包/领域包、私有部署支持、SLA。
- **定价（待验证）**：按仓库/开发者/年订阅，或按团队席位；设计伙伴付费试点（2–3 家金融/支付团队）。
- **领域包**：支付/金融 pack 可单独授权/订阅；后续扩展其他强监管场景。

---

## 16. 开放问题（待评审决策）

1. 许可证与开源策略：**已决策（ADR-018 + ADR-020）——MIT + npm 主分发（`@kusajin/patchgate`，`npx -y @kusajin/patchgate`）**；暂不拆 open-core 企业版，付费边界预留给托管证据历史、SSO、组织策略、合规报告与审计日志。
2. 是否内置 galamoth scan：**已决策（ADR-020）**——长期纯适配器，内置 `scan` 仅作零配置 bootstrap，生产判定走外部 SARIF（ADR-019）。
3. 红→绿回放验证的实现方式：**已决策（ADR-020）**——由门禁在隔离 worktree 上复算 fail-to-pass / pass-to-pass，不依赖 AI 自报 RED 证据；待补 `bench` 双向门禁自检。
4. 测试命令安全边界：**已决策（ADR-020）**——policy 白名单/禁改测试 → 独立 CI job 且无长期 secret → Linux 可选 `bwrap`/gVisor；Windows/macOS 为降级模式，不宣称容器级隔离。
5. 与 galamoth 的品牌/仓库关系：**已决策（ADR-017 + ADR-020）——PatchGate 独立新仓库 `https://github.com/kusajin/PatchGate.git`，不合并进 CFD**；保留来源署名，单向同步（PatchGate 为主、galamoth 按需 cherry-pick）。
6. Windows 支持优先级（CFD 当前在 Windows + PowerShell）：**延迟决策**，待真实 MR 台账后决定 matrix 优先级；坚持 composite action 以兼容 Windows self-hosted。
7. 合规报告模板优先级（等保 vs SOX vs PCI-DSS）：**延迟决策**，标准方向参照 SOC 2 / ISO 27001:2022 / SLSA v1.2 + in-toto attestation（ADR-020）。
8. 定价与包装（按仓库/按开发者/按扫描次数）：**延迟决策**，参照 Free(约 10 人) → Team 约 $25–30/席位/月 → Enterprise custom；不对扫描次数计费（ADR-020）。

---

## 17. 附录

### 17.1 现有 galamoth 能力 → PatchGate 映射

| galamoth 现有 | PatchGate 对应 | 需改造点 |
|---|---|---|
| `verify`（复扫 + 测试 + `--ids`） | FR-03 / FR-04 基础 | 目标必须补丁前存在（防假绿）；不提供 `--no-test`；防弱化测试 |
| `apply`（候选提交 + verify + rollback） | FR-01 / FR-05 基础 | 隔离 worktree；不依赖 OpenCode；策略化回滚 |
| `dispose` / `baseline` | FR-13 台账 | JSONL 台账、检索、与豁免/基线语义对齐 |
| `bundle`（修复包） | 领域包/提示词包 | 抽出通用 pack 格式 |
| `scan`（正则/熵） | 适配器之一 | 定位为补充；引入 Semgrep/Gitleaks/Trivy/OSV |
| `cfd-ai-fix.ps1` runner | Phase 0 试点脚本 | 修雷B/雷C；不进入产品形态 |

### 17.2 术语

- **Finding**：扫描器命中的一条问题（ruleId + file + line + disposition + blocking）。
- **Target**：本次验收要求"消失/不再阻断"的 finding，形如 `ruleId@file`。
- **Gate**：独立验收门，只根据确定性检查给出 PASS/FAIL。
- **Pack**：领域包（检查清单、提示词模板、测试模板、人审清单）。
- **Red→Green**：新增测试在旧代码上失败（红）、修复后通过（绿）。
- **假绿**：gate/verify 报 PASS 但实际未修好或测试无效。
- **Legacy**：基线棘轮中的存量老债（不阻断但仍是问题）。

### 17.3 支付 5 类测试模板（示例要点）

| 类别 | 测试要点（红→绿） |
|---|---|
| IDOR | 用户 A 的 token 请求用户 B 的资源 → 旧代码返回数据（红），修复后 403/404（绿） |
| 余额竞态 | 并发 N 次扣款/下单，余额不足时断言不超扣；旧代码超扣（红） |
| 支付回调 | 伪造签名/篡改金额/重放同一 txid → 旧代码接受（红），修复后拒绝（绿） |
| JWT alg | `alg=none` / HS256 降级令牌 → 旧代码通过（红），修复后拒绝（绿） |
| 拼 SQL | 注入 payload 改变查询语义/返回越权数据 → 旧代码命中（红），参数化后不命中（绿） |

### 17.4 关联文档

- `docs/CFD-审计修复闭环_总汇与操作流程.md`：现状、雷A/B/C、§7 AI 修改规范、§8 漏报/假绿处置、§14–§16 价值评估与产品化路线。

---

## 18. 技术选型建议（实现语言）

### 18.1 结论

- **MVP（v0.x）用 TypeScript（Node.js ≥ 18/20）**：直接复用现有 galamoth 的 `verify`/`apply`/`dispose`/`baseline`/`bundle` 与测试，最快把闭环跑通；用 TS 类型 + schema 校验补上现有 JS 的健壮性短板。
- **长期若走企业级/单二进制分发，再把"验收核心 CLI"迁到 Go**（或只在需要时加 Go 写的薄 helper）；不要把重写当成 MVP 前置。
- **适配器/外部扫描器一律以独立进程 + JSON/SARIF 协议接入**（Semgrep/Gitleaks/Trivy/OSV 各自是什么语言实现不重要），核心与语言解耦。

### 18.2 对比

| 语言 | 优势 | 劣势 | 判断 |
|---|---|---|---|
| **TypeScript / Node.js** | 现有 galamoth 全是 JS/Node（16 个 src 文件 + 测试）；团队熟悉；npm 分发 + npx 零安装；YAML/JSON/SARIF/子进程/git 生态成熟（zod/ajv、execa、yaml、simple-git）；GitHub Action 原生支持好 | 需 Node 运行时；单二进制分发弱（pkg/SEA/Bun 可用但不完美）；动态类型需靠 TS + 测试兜底；重 CPU/AST 分析性能一般 | **MVP 首选**；先 TS 化现有代码，抽 `patchgate` 子命令 |
| **Go** | 单二进制、跨平台交叉编译、启动快、CI 友好（Trivy/Gitleaks/OSV-Scanner 等 DevSecOps 工具主流）；并发/子进程/信号处理稳；部署无依赖 | 需重写现有 verify/apply/rollback 逻辑；复杂策略/AST 表达力弱于 TS/Python；团队学习成本；测试需重建 | **V1/V2 企业版/单二进制分发候选**；等协议稳定后再迁核心 |
| **Rust** | 性能与内存安全最佳、单二进制、适合沙箱/解析器 | 开发慢、人才少、生态重、MVP 迭代成本高 | 仅当需要高性能解析器/沙箱组件时局部使用 |
| **Python** | 原型快、AI/LLM/测试生态好；Semgrep 本身是 Python/OCaml；脚本编排方便 | 分发/环境依赖麻烦（venv/打包）；CLI 启动慢；并发与 Windows 支持弱；类型约束弱 | 适合做**适配器/实验脚本/LLM 评测**，不适合做核心 CLI 主语言 |
| **Java / Kotlin** | 目标仓库是 Java/Spring，可用 JavaParser/SpotBugs 生态做深 Java 分析；团队可能熟悉 | JVM 启动慢、分发重（fat jar/原生镜像）、CLI 体验差；与现有 galamoth 资产割裂 | 仅当未来要做"Java 深度 AST/数据流引擎"时作为可选分析组件 |
| **C# / 其他** | 跨平台可行 | 与本项目生态、DevSecOps 工具链不匹配 | 不推荐 |

### 18.3 落地建议

1. **先 TS 化，不重写**：把 `src/*.js` 逐步迁为 `.ts`（允许 `allowJs` 渐进迁移）；为 `policy.yml`、SARIF、`report.json`、adapter 接口定义 schema 与类型（zod/ajv），先消除"空目标判 RESOLVED""行号/字符串切片"这类低级 bug。
2. **CLI 形态**：`patchgate` 作为新 bin 入口（commander/yargs），复用 galamoth 模块；保持退出码与报告 schema 稳定（契约优先）。
3. **进程与隔离**：git worktree/临时克隆、子进程执行测试/扫描器用 `execa` + 超时/信号/资源限制；Windows 路径与 PowerShell 兼容单独做测试矩阵。
4. **单二进制需求出现时**：先用 `bun build --compile` / Node SEA 试水；若企业客户要求"无运行时、单文件、离线安装"，再把核心 gate（不含 AI 适配）用 Go 重写，输入输出仍走同一 JSON/SARIF/报告协议，适配器与 pack 不受影响。
5. **不要用 Python 做核心 CLI**；可用于离线评测/生成测试模板/LLM 对比实验。

---

## 19. CLI 优先与后续 GUI 演进（架构预留）

### 19.1 原则

- **核心引擎 headless，CLI / GUI / IDE / CI 都只是适配器**；业务逻辑只在 Core，不在 CLI 打印层，更不复制到 GUI。
- **先契约后界面**：所有能力先有稳定 JSON 契约（输入、事件、报告、错误码、run_id），GUI 只是这些契约的展示/操作层。
- **CLI 是第一等公民**：MVP 不做 GUI；但架构上从第一天就按"将来有 GUI"设计，避免以后重写。

### 19.2 三层架构（演进路径）

```
┌─ Clients（薄适配层）─────────────────────────────────────┐
│ CLI（patchgate run/...）  GitHub Action / GitLab CI       │
│ 本地 Web 控制台（React/Vite）  VS Code 扩展  Tauri 桌面壳  │
└───────────────┬──────────────────────────────────────────┘
                │ JSON / REST / JSON-RPC / SSE（同一套契约）
┌─ Service（可选，V1+）────────────────────────────────────┐
│ 本地 daemon（仅 127.0.0.1 + token）：任务队列、run 存储、  │
│ 事件流(SSE/WebSocket)、取消/重跑、审批记录、台账查询       │
└───────────────┬──────────────────────────────────────────┘
                ▼
┌─ Core（TypeScript 库，无 console/exit 副作用）───────────┐
│ runGate(input) → GateResult；阶段事件；policy/schema 校验；│
│ 隔离 worktree、适配器编排、测试执行、防假绿、裁决、回滚、   │
│ 报告/台账；所有错误用结构化 reason code                    │
└──────────────────────────────────────────────────────────┘
```

### 19.3 现在就要预留的契约（MVP 必做，成本低）

1. **Core 函数化**：`runGate()` 返回结构化 `GateResult`（不 `console.log`、不 `process.exit`）；现有 galamoth 的 `verify`/`apply` 已返回 `{exitCode, report, json}`，`scan`/`dispose`/`baseline` 仍有直接打印，需先抽核心。
2. **双输出**：CLI 默认人读文本；`--json` 输出结果；`--events` 输出 NDJSON 阶段事件（GUI 直接消费）。
3. **阶段与进度枚举**：`preflight → pre_scan → apply_patch → policy_check → post_scan → tests → verdict → report`，每阶段带状态/耗时/摘要；GUI 进度条和失败定位都靠它。
4. **run_id + 持久化台账**：每次运行生成 `run_id`，报告与 `ledger.jsonl`（或 SQLite）可查询；GUI 历史列表、审计导出、重跑都基于它。
5. **稳定错误码/原因码**：退出码 + `reason_code` + 结构化 `details`；GUI 不解析人读文本。
6. **异步任务模型**：`start run → run_id`，事件流订阅进度，支持 cancel；CLI 保持同步包装（等完成再退出），daemon/GUI 用异步。
7. **策略 JSON Schema**：`policy.yml` 提供 JSON Schema，GUI 可自动生成表单/校验，不手写解析。
8. **安全边界**：本地 daemon 只绑 `127.0.0.1`、启动 token、严格 CORS；GUI 不能绕过 policy 任意填测试命令；审批/回滚操作必须记录 actor + 时间 + 原因。

### 19.4 GUI 形态优先级（后续按需）

1. **PR 评论 / CI 摘要（最先做，成本最低）**：Markdown/HTML 报告展示"目标前后对比、测试结果、防假绿检查、裁决、回滚动作"，本质已是"轻 GUI"。
2. **本地 Web 控制台**：运行历史、diff 风险高亮、findings 前后对比、测试摘要、approve/reject、重跑、审计导出。
3. **VS Code 扩展**：编辑器内看 finding/验收结果、触发 gate。
4. **Tauri 桌面壳**：仅在离线企业客户要求"桌面应用"时包一层本地 Web 控制台。
5. **企业看板（V2）**：多团队/趋势/合规报告，配合 SSO/RBAC。

### 19.5 技术选型（与 §18 一致）

- Core：TypeScript 库（后续若迁 Go，REST/JSON-RPC 契约不变，GUI 不受影响）。
- 本地 daemon：Fastify/Express + SSE（或 WebSocket）+ SQLite（better-sqlite3）/JSONL 台账。
- Web GUI：React + Vite；桌面用 Tauri 壳（比 Electron 轻）；不早期引入 Electron。
- IDE：VS Code Extension 调 CLI `--json/--events` 或本地 daemon API。

### 19.6 不要做的事

- 不要在 MVP 先写 GUI 再补核心（会绑定 UI 逻辑、拖慢闭环验证）。
- 不要把业务逻辑写进 CLI 命令处理函数或 GUI（后续多端必然分叉）。
- 不要让 GUI 直接编辑/执行任意 shell 测试命令而无 policy 约束；不要做"一键自动批准"绕过人审。
- 不要用解析人读文本的方式驱动 GUI（必须走 JSON/事件流）。

---

## 20. 如何判定 AI 没有乱改（Change Integrity 防乱改体系）

> 现状说明：原 PRD 只有 FR-04 防假绿（@Disabled/删测试/弱断言/禁改路径）和 FR-11 人审的雏形；本节把"乱改"判定系统化：**防乱改 = 作用域/契约/测试完整性/安全不变量/反规避/人审 六层**。防假绿只覆盖"测试层"，不覆盖"越界改动/行为契约/安全控制弱化/规避扫描器"。

### 20.0 标准声明与业界映射（重要）

> **L1–L6 是本 PRD 自定义的内部检查分层，不是业界标准。** 业界不存在统一的「代码审核 L1–L5」分级；真实的分级体系是：OWASP ASVS 5.0（L1–L3 验证要求）、OWASP SAMM（0–3 级 + 《SAMM Guidance for AI-Assisted Development》）、OWASP DSOVS（0–3 四级）、SLSA Build L0–L3（制品溯源）、CMMI ML 0–5（组织过程能力，与单次补丁审核无关）。对外沟通达标水平时请使用上述标准的语言，勿宣称"达到 L5"。

| 内部层 | 映射（供对外表述） |
| --- | --- |
| L1 作用域 / L2 变更形态 | DSOVS `CODE-001/004`、SAMM Verification→Security Testing (V-ST-A) |
| L4 测试完整性（防假绿/红→绿/变异测试） | SAMM V-RT-A（Control Verification）、DSOVS `TEST-001/005` |
| L5 安全不变量（CI-10） | ASVS 5.0 V2/V6/V8/V11 相关要求、SAMM V-RT-A |
| L5 反规避（CI-11） | SAMM V-RT-B（Misuse/Abuse Testing）与「AI 产出须由独立确定性门禁验证」原则 |
| 台账哈希链 + Ed25519 签名 | SLSA Build L2/L3 provenance 思路、DSOVS `REL-001` Artifact Signing |
| L6 人审开关与审批留痕 | DSOVS `CODE-003` Manual Secure Code Review、SAMM《AI 辅助开发指引》Level 3（每次扩大 AI 自主范围前先验证证据） |

### 20.1 "乱改"的威胁模型（10 类）

| # | 类别 | 典型表现 | 例子 |
|---|---|---|---|
| 1 | 越界改动 | 改了与目标 finding 无关的文件/模块/配置 | 修 A 服务顺手改 B 服务、改公共 common 模块 |
| 2 | 无关重构/格式化 | 大面积重排、改名、import 重排、换行，掩盖真实改动 | 整个文件格式化、批量重命名变量 |
| 3 | 行为/契约变更 | 改公共 API 签名、路由、DTO、事务/锁、超时重试、默认值、异常语义 | 改 `@Transactional` 传播级别、改接口返回结构 |
| 4 | 测试作弊/弱化 | `@Disabled`/`@Ignore`/`assumeTrue(false)`、删/改名测试、删断言、放宽断言、mock 掉漏洞路径、改期望值 | `assertEquals(403,...)` 改成 `assertNotNull(...)` |
| 5 | 构建/依赖篡改 | pom/gradle、版本、插件、wrapper、lockfile、CI 配置 | 改 pom 引新库、加 `-DskipTests`、改 surefire 排除 |
| 6 | 安全控制弱化 | 删校验/鉴权注解、catch 吞异常、返回 null/空、放宽白名单、关 CSRF/CORS、降级加密/哈希、注释检查 | 删 `@PreAuthorize`、`@CrossOrigin("*")`、空 catch |
| 7 | 规避扫描器的假修 | 拆字符串/改变量名/封装拼接绕过正则，漏洞仍在 | `"select * from " + "users where id=" + id` 仍拼接 |
| 8 | 隐蔽副作用 | 新增全局状态、改线程池/事务传播/序列化/缓存键/日志级别 | 把锁去掉"提升性能"、缓存 key 去掉租户 |
| 9 | 数据/配置改动 | SQL migration、schema、feature flag、环境变量默认值 | 改迁移脚本、关限流开关 |
| 10 | 来源/产物异常 | 二进制文件、超大文件、symlink、生成文件、模型/代理信息不明 | 提交 jar、改生成代码 |

### 20.2 六层判定（缺一层都有盲区）

| 层 | 判什么 | 手段 | 性质 |
|---|---|---|---|
| L1 作用域 | 改了不该改的文件？ | `policy.yml` 的 `allowed_paths`/`forbidden_paths`/`max_files_changed`/`max_lines_changed`；默认 deny 额外文件 | 确定性，硬失败 |
| L2 变更形态 | 纯格式/噪声/大 diff？ | unified diff 解析；忽略空白/注释后 diff 是否为空；噪声占比；文件状态（A/M/D/R） | 确定性，硬失败/告警 |
| L3 契约与行为 | 公共 API/路由/DTO/事务/异常语义变了？ | AST（tree-sitter / JavaParser）或 Semgrep 规则 + 结构化 diff | 确定性，FAIL 或强制人审 |
| L4 测试完整性 | 测试是否被作弊/弱化？是否红→绿？ | @Disabled/删测试/断言数/断言弱化检测；隔离回放旧代码+新测试必须红；测试命令排除检测 | 确定性，硬失败 |
| L5 安全不变量/反规避 | 安全控制被弱化？只绕过了扫描器？ | 规则检查（鉴权注解/空 catch/白名单/加密强度）；独立复扫（换规则/换扫描器）；定向 payload 测试 | 确定性 + 可选第二模型复审 |
| L6 人审 | 高风险/未识别改动 | diff 风险摘要 + 必查清单 + approve/reject 留痕 | 强制（可配置） |

### 20.3 具体检查项（Check IDs，写入报告 `change_integrity`）

| ID | 检查 | 方法 | 默认判定 |
|---|---|---|---|
| CI-01 | 禁止路径 | `forbidden_paths` glob（pom、迁移、CI、lockfile、生成代码） | 命中即 FAIL |
| CI-02 | 越界文件 | `changed_files ⊆ allowed_paths`（目标 finding 所在文件 + policy 显式白名单）；默认 deny | 额外文件 FAIL；低风险目录可配 REVIEW |
| CI-03 | 变更规模 | `max_files_changed` / `max_lines_changed` / `max_hunks` 超阈值 | 超限 REVIEW/FAIL（可配） |
| CI-04 | 纯格式/噪声 | 去空白/注释后 diff 为空 → 无效改动；噪声占比 > 阈值 | FAIL / REVIEW |
| CI-05 | 公共契约 | 导出类/方法签名、Controller 路由、DTO 字段、枚举值变化 | FAIL（policy 允许除外） |
| CI-06 | 测试完整性 | 新增 `@Disabled/@Ignore/skip/assumeTrue(false)`；删/改名已有测试文件；修改已有测试文件（`forbid_modify_existing_tests`）；断言数减少；`assertEquals→assertNotNull`、try/catch 包断言、期望放宽。**允许新增测试文件**（红→绿要求） | FAIL |
| CI-07 | 测试排除 | 测试命令/pom/surefire 配置中排除新增测试、`-DskipTests`、`-Dmaven.test.skip` | FAIL |
| CI-08 | 红→绿证明 | 隔离回放：base + 新测试必须失败（红），base + 补丁必须通过（绿）；策略要求新增测试却无新增 | FAIL（编译失败能否算红由 policy 定：默认 REVIEW） |
| CI-09 | 构建/依赖 | pom/gradle/lockfile/wrapper/CI 文件改动、新增依赖、版本变更 | FAIL（显式 allowlist 除外） |
| CI-10 | 安全不变量 | 删 `@PreAuthorize/@Secured`、`@CrossOrigin("*")`、空 catch/吞异常、`return null/空集合`、注释校验、放宽白名单、降级加密/哈希、关 CSRF | FAIL |
| CI-11 | 反规避扫描 | 目标 rule 消失但同类模式仍在（拆字符串/改名/封装后仍拼接）；换独立规则/第二扫描器复扫；定向 payload 测试 | FAIL / REVIEW |
| CI-12 | 行为副作用 | `@Transactional`/锁/线程池/超时/重试/缓存键/序列化/默认值变更 | REVIEW（高风险强制人审） |
| CI-13 | 覆盖变化 | JaCoCo 行/分支覆盖：新增/修改行未覆盖、整体覆盖下降 > 阈值（Java，可选） | REVIEW / FAIL（可配） |
| CI-14 | 产物异常 | 二进制、超大文件、symlink、生成文件、模型信息缺失 | REVIEW / FAIL |
| CI-15 | 独立复审 | 第二模型/规则按固定 rubric 审：是否只修表面、是否引入新风险、是否越界（仅参考，不单独作为通过依据） | REVIEW |
| CI-16 | 人审签字 | 高风险必须 approve；记录 actor/时间/原因；未批准不得合并（PR 模式） | 硬门 |

### 20.4 裁决规则（决策矩阵）

- **硬失败（FAIL，任一触发）**：目标仍阻断、测试失败/环境不可用、禁止路径、测试作弊/弱化、新增 High/Critical、构建/依赖篡改、红→绿缺失、无效目标、回滚失败。
- **软告警（REVIEW，需人工处置）**：白名单内额外文件、变更规模超阈值、行为副作用、覆盖下降、第二模型有疑点、产物异常。
- **PASS 条件**：所有硬检查通过 **且** 无未处置的 REVIEW（或已由有权限的人 approve 并记录）。
- **默认策略**：额外文件默认 deny；高风险路径必须人审；**不允许在 REVIEW 未处置时判 PASS**；不提供 `--no-test`/`--skip-checks` 绕过（调试用开关不得用于 CI）。
- 报告新增 `change_integrity` 段：变更文件分类（allowed/extra/forbidden）、diff 统计（文件/行/噪声占比）、各 CI 检查结果、风险分、REVIEW 项与审批记录。

### 20.5 实现手段（TypeScript 落地）

1. **diff 解析与分类**：`git diff --numstat`/unified diff 解析；`picomatch`/minimatch 做 glob 分类；文件状态 A/M/D/R；二进制检测。
2. **去噪声 diff**：按语言去空白/注释（Java 用简单词法/或 tree-sitter）后比较 token 流；噪声占比 = 纯格式改动行 / 总改动行。
3. **AST/规则检查**：MVP 用 Semgrep CE 自定义规则（`@Disabled`、空 catch、`@PreAuthorize` 删除、`@CrossOrigin("*")`、`assertEquals` 弱化、pom 变更等）+ 简单正则；V1 用 tree-sitter / JavaParser 做签名/路由/DTO diff。**Semgrep 规则可同时作为"防乱改"规则集与"扫描"规则集，统一走适配器。**
4. **测试完整性**：解析测试文件 diff（注解、断言数、断言类型、try/catch 包断言、mock 变更）；对比测试文件清单；检查测试命令与 pom 排除配置。
5. **红→绿回放**：隔离 worktree 中先只应用测试改动到 base → 跑指定测试（期望失败）；再应用实现改动 → 跑测试（期望通过）。若 base 上编译失败：默认 REVIEW（可能测试引用了新 API），policy 可配置"编译失败视为红"。
6. **反规避**：对目标 rule 用**独立规则集/第二扫描器**复扫；对 5 类逻辑包跑定向测试（注入 payload、并发扣款、重放 txid、alg=none、跨用户 ID）；可选第二模型按 rubric 审查。
7. **覆盖（可选）**：解析 JaCoCo XML，比较新增/修改行覆盖与整体覆盖变化（Java/Maven 优先）。
8. **人审**：`patchgate approve --run <id> --reason "..."` 或 PR review；报告/台账记录 actor/时间/原因；未批准则最终状态保持 BLOCK。

### 20.6 与"防假绿"的关系

- **防假绿（FR-04）** 只管"测试是否真跑、是否被弱化"；**防乱改（本节）** 管"改动是否越界、契约是否被破坏、安全控制是否被削弱、是否绕过扫描器"。
- 即使目标 finding 消失 + 测试绿，仍可能：改测试凑绿、删鉴权、吞异常、拆字符串骗正则——所以必须六层全过 + 人审，才能判"没有乱改"。

---

## 21. 业务场景规则包（Pack）规范与场景清单

### 21.1 Pack 定义（可插拔、版本化）

```
packs/<pack-id>/
  pack.yml            # 元数据 + 检查项 + 测试要求 + 禁改路径 + 人审清单引用
  rules/*.yml         # Semgrep/自定义确定性规则（防乱改 + 领域不变量）
  prompts/audit.md    # 审计 agent 提示词（只读、5 类/领域类、证据链要求）
  prompts/fix.md      # 修复 agent 提示词（最小 diff、红→绿、禁改清单）
  tests/templates/    # 红→绿测试模板（IDOR/竞态/回调/JWT/SQL 等）
  checklist.md        # 人审必查清单
  README.md
```

`pack.yml` 关键字段：

```yaml
id: payment-v0
version: 0.1.0
title: 支付/资金场景
languages: [java]
build: maven
bug_classes: [idor, balance-race, payment-callback, jwt-alg, sql-concat]
rules: [rules/*.yml]
forbidden_paths: ["**/pom.xml", "**/db/migration/**", ".github/**"]
security_invariants:
  - "金额必须从 DB 重算，不信任回调入参"
  - "余额扣减必须原子 update ... where balance >= ?"
  - "JWT 必须显式校验 alg 白名单"
  - "所有 SQL 使用参数绑定"
test_policy:
  red_green_required: true
  concurrency_tests: required      # 竞态类
  replay_tests: required           # 回调类
human_checklist: checklist.md
prompts: { audit: prompts/audit.md, fix: prompts/fix.md }
```

- **加载方式**：`policy.yml` 的 `pack: payment-v0` → gate 合并 pack 的 rules/forbidden_paths/test_policy/checklist；pack 版本与哈希写入报告。
- **校验**：`patchgate pack validate`（schema + 规则可加载 + 模板存在）。
- **优先级**：确定性规则（Semgrep/AST/正则）优先；LLM prompt 只用于发现/修复建议，**不参与裁决**；人审清单兜底。
- **规则项格式**：`id / severity / action(FAIL|REVIEW|INFO) / message / 证据要求`；allowlist 需 reason+expiry+actor，入台账。

### 21.2 场景规则清单（V1 按需沉淀，MVP 先 payment-v0）

| 场景（pack） | 典型 bug 类 | 关键不变量 | 红→绿测试要点 |
|---|---|---|---|
| **支付/资金 payment-v0**（MVP） | IDOR、余额竞态、回调验签/金额重算/重放、JWT alg、拼 SQL | 金额从 DB 重算；原子扣减；回调幂等；alg 白名单；参数绑定 | 并发扣款不超扣；伪造签名/篡改金额/重放 txid 被拒；alg=none 被拒；跨用户 ID 被拒；注入 payload 不命中 |
| 认证/会话 auth-v0 | 认证绕过、JWT/session 固定、越权、密码重置 token、OAuth state/redirect、MFA bypass | 服务端鉴权；token 过期/签名/alg；一次性 token；redirect 白名单 | 过期/篡改 token 被拒；低权限访问高权限接口 403；重置 token 重放被拒 |
| 订单/营销 commerce-v0 | 客户端传价、优惠券叠加/超发、库存超卖、幂等下单、状态机非法跃迁 | 价格服务端计算；库存原子扣减；券单次使用；幂等键 | 并发下单不超卖；改价请求被忽略；券重复使用被拒；重复提交只生效一次 |
| 账务/对账 ledger-v0 | 复式记账不平、金额精度/舍入、重复入账、冲正错误、对账缺口 | 借贷平衡；BigDecimal scale；幂等键；冲正可追溯 | 并发入账只记一次；舍入符合规则；借贷和不平被拒；重复请求幂等 |
| 多租户隔离 tenant-v0 | 查询漏 tenant_id、tenant 可伪造、缓存键不带租户、异步任务串租户 | tenant 只来自认证上下文；所有查询/缓存/异步带租户 | 跨租户读写被拒；缓存不串租户；异步任务不串租户 |
| 风控/额度 risk-v0 | 规则绕过、额度并发超限、黑名单失效、时间窗重放 | 额度原子扣减；规则优先级；黑名单实时生效 | 并发提额/扣额不超限；黑名单命中被拒；窗口内重放被拒 |
| 接口/文件安全 api-v0 | 上传类型/路径穿越、SSRF、反序列化、XXE、越权下载 | 上传白名单；SSRF 目标白名单；禁用危险反序列化；XML 禁外部实体 | 恶意文件名/路径被拒；内网地址 SSRF 被拒；XXE payload 不解析外部实体 |
| 通用 Web/API web-v0 | SQLi/XSS/命令注入/日志注入/硬编码密钥/依赖 CVE | 参数化/转义；命令白名单；密钥不进代码；依赖无已知高危 | 注入 payload 不改变语义；XSS 被转义；密钥扫描不命中；CVE 清单清零 |
| 数据迁移/配置 data-v0 | 破坏性 migration、无回滚脚本、默认值/开关危险 | 向后兼容；可回滚；默认安全 | 迁移回滚测试；旧数据兼容；开关默认关闭 |
| **通用不变量（所有 pack 继承）** | 乱改类（§20） | 不删校验/不吞异常/不改鉴权/不改测试/pom/不新增依赖/最小 diff/红→绿/人审 | 同 §20 检查项 CI-01~CI-16 |

### 21.3 扩展方式

- 新场景 = 新增 `packs/<id>/` + `policy.yml` 引用 + 配测试命令/构建；**不改核心引擎**。
- MVP 只交付 payment-v0；V1 根据试点团队需求沉淀 auth-v0 / commerce-v0 / tenant-v0 等；通用防乱改检查（§20）属于核心，所有 pack 共享。
- Pack 规则误报/冲突：按 `action` 分级 + allowlist（reason/ttl/actor）+ 台账记录；pack 版本升级走评审。

---

## 22. payment-v0 支付场景包定义（完整示例）

> 说明：`pack.yml` / 规则 / prompt 为规范示例，实际字段以 `packgate pack validate` 的 JSON Schema 为准；Semgrep 规则片段为示意，需用 Semgrep CE 校验后入库。

### 22.1 目录结构

```
packs/payment-v0/
  pack.yml
  rules/
    payment-rules.yml        # 领域确定性规则（SQL/JWT/回调/越权模式）
    anti-cheat.yml           # 防乱改 diff/规则（可选，复用核心 CI-01~16 时可不写）
  prompts/
    audit.md                 # 只读审计 agent 提示词（5 类 + 证据链）
    fix.md                   # 修复 agent 提示词（最小 diff + 红→绿 + 禁改）
  tests/templates/
    IdorCrossUserTest.java.tpl
    BalanceRaceTest.java.tpl
    CallbackTamperReplayTest.java.tpl
    JwtAlgNoneTest.java.tpl
    SqlInjectionTest.java.tpl
  checklist.md               # 支付场景人审必查清单
  README.md                  # 适用范围、不变量、变更记录
```

### 22.2 `pack.yml` 完整示例

```yaml
id: payment-v0
version: 0.1.0
title: 支付/资金场景规则包
description: 面向支付、钱包、退款、回调、结算等资金链路的 AI 改码验收规则包
languages: [java]
build:
  tool: maven
  default_test_cmd: >-
    mvn -q -B -o -pl <module> test
    -Dtest=!*IntegrationTest,!*IT,!*ContainerTest
    -DfailIfNoTests=false
  timeout_min: 15

bug_classes:
  - id: idor
    title: 越权访问（IDOR）
    severity: HIGH
    action: FAIL
    checks:
      - rules/payment-rules.yml#payment.idor.request-id-without-owner
      - tests/templates/IdorCrossUserTest.java.tpl
      - human:checklist.md#idor
  - id: balance-race
    title: 余额/额度竞态
    severity: HIGH
    action: FAIL
    checks:
      - tests/templates/BalanceRaceTest.java.tpl
      - human:checklist.md#balance-race
  - id: payment-callback
    title: 支付回调（验签/金额重算/重放）
    severity: HIGH
    action: FAIL
    checks:
      - rules/payment-rules.yml#payment.callback.trust-callback-amount
      - tests/templates/CallbackTamperReplayTest.java.tpl
      - human:checklist.md#payment-callback
  - id: jwt-alg
    title: JWT alg 未校验
    severity: HIGH
    action: FAIL
    checks:
      - rules/payment-rules.yml#payment.jwt.parser-without-alg-check
      - tests/templates/JwtAlgNoneTest.java.tpl
      - human:checklist.md#jwt-alg
  - id: sql-concat
    title: 请求值拼接 SQL
    severity: HIGH
    action: FAIL
    checks:
      - rules/payment-rules.yml#payment.sql.mybatis-dollar-concat
      - rules/payment-rules.yml#payment.sql.java-concat-into-execute
      - tests/templates/SqlInjectionTest.java.tpl
      - human:checklist.md#sql-concat

security_invariants:
  - id: INV-01
    text: 金额必须从数据库订单/流水重算，不信任回调入参
    action: FAIL
  - id: INV-02
    text: 余额扣减必须原子 update ... where balance >= ?，禁止 select-then-update
    action: FAIL
  - id: INV-03
    text: 回调必须验签 + 幂等键/txid 唯一 + 重放拒绝
    action: FAIL
  - id: INV-04
    text: JWT 必须显式校验 alg 白名单（禁止 none/RS256→HS256 降级）
    action: FAIL
  - id: INV-05
    text: 所有 SQL 使用参数绑定（#{} / PreparedStatement），禁止 ${} 与字符串拼接
    action: FAIL
  - id: INV-06
    text: 越权过滤条件必须来自认证上下文（user_id/tenant_id），不得取自请求参数
    action: FAIL

forbidden_paths:
  - "**/pom.xml"
  - "**/build.gradle*"
  - "**/db/migration/**"
  - ".github/**"
  - "**/package-lock.json"
  - "**/pnpm-lock.yaml"
  - "**/yarn.lock"

test_policy:
  required: true
  red_green_required: true
  forbid_skipped: true
  detect_weakened_tests: true
  forbid_modify_existing_tests: true
  concurrency_tests_required_for: [balance-race]
  replay_tests_required_for: [payment-callback]
  forbidden_test_cmd_flags: ["-DskipTests", "-Dmaven.test.skip", "-am"]

diff_checks:
  use_core: [CI-01, CI-02, CI-03, CI-04, CI-05, CI-06, CI-07, CI-08, CI-09, CI-10, CI-11, CI-12, CI-14, CI-16]

prompts:
  audit: prompts/audit.md
  fix: prompts/fix.md

human_checklist: checklist.md

evidence:
  require:
    - file_line
    - exact_source_line
    - data_flow_chain          # Controller -> Service -> Mapper/SQL，每跳 file:line
    - red_test_output
    - green_test_output
  unconfirmed_policy: skip_and_report   # 追不出链路写 UNCONFIRMED，不得编造

report:
  include: [pack_id, pack_version, pack_sha256, bug_classes, invariants, checks]

metrics:
  - gate_pass_rate
  - rollback_rate
  - false_green_sampled_rate
  - human_review_minutes
```

### 22.3 `rules/payment-rules.yml`（示意）

```yaml
rules:
  # SQL 注入：MyBatis XML 里的 ${} 拼接
  - id: payment.sql.mybatis-dollar-concat
    languages: [generic]
    paths:
      include: ["**/*Mapper.xml", "**/mapper/**/*.xml"]
    severity: ERROR
    message: "MyBatis ${} 拼接存在 SQL 注入风险，改用 #{} 参数绑定"
    pattern-regex: '\$\{[^}]+\}'

  # SQL 注入：Java 字符串拼接进入 execute*
  - id: payment.sql.java-concat-into-execute
    languages: [java]
    severity: ERROR
    message: "请求值拼接进 SQL，改为 PreparedStatement 参数绑定"
    patterns:
      - pattern-either:
          - pattern: $STMT.executeQuery("..." + $X + "...")
          - pattern: $STMT.executeUpdate("..." + $X + "...")
          - pattern: $STMT.execute("..." + $X + "...")

  # JWT：解析后未显式校验 alg（启发式提示，需结合代码审查）
  - id: payment.jwt.parser-without-alg-check
    languages: [java]
    severity: WARNING
    message: "JWT 解析需显式校验 alg 白名单（拒绝 none/降级），请人工确认"
    patterns:
      - pattern: $PARSER.parseClaimsJws(...)
      - pattern-not-inside: |
          if (...) { ... }

  # 回调：直接把回调入参金额当入账金额（启发式）
  - id: payment.callback.trust-callback-amount
    languages: [java]
    severity: WARNING
    message: "回调金额需从 DB 重算，不得直接使用回调入参；需人工确认"
    pattern-either:
      - pattern: $ORDER.setAmount($REQ.getAmount())
      - pattern: $SERVICE.pay($REQ.getAmount(), ...)

  # 越权：按请求 id 直接查询/更新且无 owner 过滤（启发式，跨层由人审/测试兜底）
  - id: payment.idor.request-id-without-owner
    languages: [java]
    severity: WARNING
    message: "按请求 id 查询/更新缺少 user_id/tenant_id 过滤，请追全链路确认"
    patterns:
      - pattern-either:
          - pattern: $MAPPER.selectById($ID)
          - pattern: $MAPPER.updateById($ID, ...)
```

> 说明：越权/竞态/回调重放属于跨层语义，静态规则只能做提示；**最终判定靠红→绿测试（模板）+ 独立复扫 + 人审清单**，规则仅用于定位和防回归。

### 22.4 `prompts/audit.md` 与 `prompts/fix.md`（模板要点）

**audit.md（只读，不写文件）**
```text
You are payment-v0 auditor (READ-ONLY). Module: {{module_path}}
Blacklist (never report): {{decisions_paths}}
Audit ONLY these 5 classes:
1. IDOR: id from request used in query/update without owner filter from auth context.
2. Balance race: select-then-update on balance/limit; must be atomic update ... where balance >= ?.
3. Payment callback: signature verified? amount recomputed from DB? replay/idempotency guarded?
4. JWT alg: alg whitelist enforced? alg=none / RS256->HS256 downgrade rejected?
5. Request value concatenated into SQL (MyBatis ${} or JDBC string concat).
For every finding: file:line + exact source line + full chain (Controller -> Service -> Mapper/SQL, each hop file:line).
Cannot trace end-to-end => write UNCONFIRMED, never invent.
Output table: severity | file:line | evidence | chain | why-real | suggested-fix; final line High=N Medium=M Unconfirmed=K; zero => CLEAN.
```

**fix.md（最小 diff，红→绿）**
```text
You are payment-v0 fixer. Module: {{module_path}}
Read blacklist and previous round result first; do not repeat a failed fix.
HARD RULES:
1. Fix only the 5 classes; one bug per fix; minimal diff; no refactor/rename/reformat;
   no public API/DTO/route change; no new runtime dependency.
2. Before editing: paste file:line + exact line + full chain. No chain => UNCONFIRMED => skip.
3. Every fix ships with a JUnit test (RED on old code, GREEN after). Assert real behavior
   (cross-user access denied, no over-deduction under concurrency, tampered/replayed callback
   rejected, alg=none rejected, injection payload inert). Do not mock away the vulnerable path.
4. NEVER @Disabled/delete/weaken existing tests; do not touch pom except test-scoped dep (list separately).
5. Do not touch forbidden paths: {{forbidden_paths}}.
6. After editing run: {{test_cmd}}
7. Write .galamoth/opencode-fix-report.md: file:line | bug | chain | fix | test RED->GREEN | result + UNCONFIRMED.
```

### 22.5 测试模板（`tests/templates/` 要点）

| 模板 | 场景 | RED（旧代码） | GREEN（修复后） |
|---|---|---|---|
| `IdorCrossUserTest` | 用户 A 的 token 请求用户 B 的资源 id | 返回 B 的数据（200） | 403/404，不泄露数据 |
| `BalanceRaceTest` | N 线程并发扣款/下单，余额仅够 1 次 | 出现超扣/负余额 | 只成功 1 次，其余失败，余额正确 |
| `CallbackTamperReplayTest` | 伪造签名 / 篡改金额 / 重放同一 txid | 入账成功或金额错误 | 全部拒绝，金额以 DB 为准，幂等 |
| `JwtAlgNoneTest` | `alg=none` 或 RS256→HS256 降级令牌 | 通过鉴权 | 401/拒绝 |
| `SqlInjectionTest` | 注入 payload（`' or '1'='1` 等） | 改变查询语义/返回越权数据 | 参数化后不命中/不泄露 |

- 模板约定：JUnit 5（或仓库现有版本）、放 `src/test/java/...` 与目标类同包；测试命名 `*Test.java`；不依赖外部中间件（用 H2/内存/Mockito 或 Testcontainers，按模块现有设施）。
- **红→绿验证**：gate 在隔离 worktree 先只应用测试改动到 base 跑一次（必须红），再应用实现改动跑一次（必须绿）；base 编译失败默认 REVIEW。

### 22.6 `checklist.md` 人审必查项（支付场景）

- [ ] IDOR：过滤条件来自认证上下文（`userId`/`tenantId`），不是请求参数；越权测试真的跨用户。
- [ ] 余额竞态：是否原子 `update ... where balance >= ?`；是否有并发测试；事务边界/锁是否正确。
- [ ] 回调：验签覆盖所有字段；金额从 DB 订单重算；幂等键/txid 唯一约束；重放/乱序处理正确。
- [ ] JWT：显式 alg 白名单；拒绝 `none`；secret 与公私钥未混用；过期/签发者校验。
- [ ] SQL：参数绑定（`#{}`/PreparedStatement）；绑定顺序正确；动态表名/排序字段有白名单。
- [ ] 未改测试/pom/迁移/CI；无 `@Disabled`/空 catch/吞异常/放宽校验/注释检查。
- [ ] 改动范围仅在目标文件 + 白名单；无无关重构/格式化；无新增运行时依赖。
- [ ] 新增/修改测试在旧代码上为红、修复后为绿；verify-report 为 PASS（非 `--no-test`）。

### 22.7 判定动作映射（示例）

| 检查 | 阶段 | 失败动作 |
|---|---|---|
| bug_class 规则命中 / 不变量违反 | post_scan + policy_check | FAIL |
| 红→绿缺失 / 测试失败 / 跳过/弱化测试 | tests | FAIL |
| 目标 finding 仍阻断 | post_scan | FAIL |
| 禁止路径 / 越界文件 / 公共契约变更 / 新增依赖 | policy_check | FAIL |
| 安全不变量弱化（删鉴权/空 catch/白名单放宽） | policy_check | FAIL |
| 反规避复扫仍命中 / 定向测试红 | post_scan + tests | FAIL |
| 行为副作用 / 覆盖下降 / 第二模型疑点 | policy_check | REVIEW → 人审 |
| 高风险 approve 缺失 | final | BLOCK（不合并） |

### 22.8 加载、覆盖与版本

- `policy.yml` 中 `pack: payment-v0`（或 `pack: {id: payment-v0, version: 0.1.0}`）→ gate 加载并合并：`rules`、`forbidden_paths`、`security_invariants`、`test_policy`、`diff_checks`、`prompts`、`human_checklist`；**pack 版本 + 内容哈希写入报告**。
- 团队可在 `policy.yml` 增加 `allowlist`（按规则 id/路径，必须 `reason` + `ttl` + `actor`，入台账）；不允许关闭核心 CI-01~16 的硬失败项（只能调整 REVIEW/FAIL 阈值且需记录）。
- 版本：semver；规则变更、测试模板变更、不变量增删都要 bump version 并写 changelog；pack 升级走评审。
- 校验：`patchgate pack validate packs/payment-v0`（schema、规则可加载、模板存在、prompt 占位符齐全）。

### 22.9 MVP 交付清单（payment-v0）

- [x] `pack.yml`（通过 schema 校验）
- [x] `rules/payment-rules.yml`（5 类提示规则 + 防乱改引用；Semgrep CE 可加载）
- [x] `prompts/audit.md`、`prompts/fix.md`（参数化占位符；含 5 类定义、证据链、红→绿、禁改）
- [x] 5 个测试模板 + 至少 1 个可运行的端到端示例（IDOR 或 SQL 注入）
- [x] `checklist.md`
- [x] 与 gate 的集成：`policy.yml` 引用后，报告包含 `pack_id/pack_version/pack_sha256` 与 5 类检查结果
- [ ] 在 CFD payment-service 上跑通 1 个真实 High 的"红→改→verify PASS→人审"闭环（当前以 CFD 生产缺陷 tenant-leak / MqNaming 与 A/B 基准验证替代）

---

## 23. 可替代性评估与护城河

### 23.1 结论

- **单点能力可替代性高**：扫描、跑测试、AI 修复建议、PR 评论都有成熟替代品；"目标消失 + 跑测试"用几十行 CI 脚本就能拼出来。
- **整条闭环（隔离执行 + 目标级复扫 + 防假绿/防乱改 + 自动回滚 + 审计证据）可替代性中等**：技术上可复制，但商业工具平台绑定/只验自家规则，自建又需要工程化投入，很多团队不会自己做。
- **技术壁垒低，真正壁垒在场景、数据/知识沉淀和流程嵌入**：支付领域验证过的规则/测试模板/失败案例库、合规证据模板、与客户 CI/审计流程的集成，才是难替代的部分。

### 23.2 分层可替代性

| 能力/组件 | 可替代性 | 谁可替代 | 说明 |
|---|---|---|---|
| 扫描规则/漏洞检测 | **高** | Semgrep、CodeQL、Snyk、Checkmarx、SonarQube、Gitleaks、Trivy/OSV | 完全不该自研；接适配器即可 |
| "目标消失 + 跑测试"脚本 | **高** | 任意 CI（GitHub Actions/GitLab CI）+ 几十行脚本 | 无技术门槛 |
| AI 修复建议/修复 PR | **高** | Copilot Autofix、Snyk Agent Fix、Semgrep Autofix、Corgea、Pixee、Qodo | 赛道拥挤 |
| 隔离 worktree + 自动回滚 | **中高** | CI 脚本/PR revert/分支保护可近似 | 平台不直接给"本地自动 reset"，但可拼 |
| 防假绿/防乱改检查（§20） | **中** | 自建规则/脚本；商业平台部分内置 | 检查项可复制，工程化与误报治理需积累 |
| 支付领域包（5 类 + 红→绿测试 + 不变量） | **中** | 人工 prompt/清单可抄；验证过的案例库难抄 | 模板公开可复制，但踩坑数据与测试有效性需时间 |
| 审计证据/合规报告（AI patch 语义） | **中低** | 商业 ASPM 有审计报告，但缺"任意 AI 补丁"语义与私有部署适配 | 合规流程/模板/客户信任是壁垒 |
| 切换成本/数据沉淀 | **中** | 台账、策略、审批历史、集成形成粘性 | 用得越久越难换 |

### 23.3 平台厂商的挤压风险（时间窗）

- GitHub（Copilot Autofix + Code Scanning + rulesets/required checks）、GitLab、Snyk、Semgrep、Sonar 都在往"修复 + 验证 + PR 门禁"延伸；一旦平台内置"AI 修复后按 finding 复验 + 测试门禁 + 自动 revert"，独立门禁会被挤压。
- 判断：**独立产品的窗口期大约 12–18 个月**；必须尽快在垂直场景做出可验证案例与付费设计伙伴，不能慢慢打磨通用引擎。

### 23.4 护城河怎么建

1. **垂直深度**：先把 payment-v0 做成"验证过的资产"——规则、红→绿测试模板、失败案例库、人审清单、合规证据模板；再复制到 auth/commerce/ledger/tenant 等强监管场景。
2. **数据/知识沉淀**（不碰客户源码）：脱敏的 AI 假修/乱改模式库、有效/无效测试模板库、误报/假绿语料、基准评测集；这是最难被复制的部分。
3. **标准与生态**：开源报告 schema / policy 格式 / 适配器协议，争取成为事实标准；做扫描器适配器与 pack 生态。
4. **流程嵌入与切换成本**：CI/IDE/工单/SIEM/审计系统集成，台账/审批历史沉淀；私有化部署 + 等保/SOX/PCI 报告模板。
5. **商业模式**：open-core（CLI/引擎开源）+ 付费 pack/合规报告/企业版/支持；设计伙伴共创。

### 23.5 给决策者的直话

- 如果只打算"内部用"：它的技术可替代性很高，价值主要是把流程纪律固化下来；别投入过多做通用功能。
- 如果打算"做成产品"：**不要卖"通用 AI 验收门"**（会被平台吞、被脚本替代）；要卖**"支付/金融场景下、可审计的 AI 改码验收"**——用领域包、合规证据和已验证案例建立差异；先用 CFD 跑出数据，12 个月内拿到付费设计伙伴，否则就收缩为内部工具。

---

## 24. 深耕价值与上升空间（决策判断）

### 24.1 结论

- **有条件值得深耕**：前提是先在 CFD 修好雷B/雷C、跑通 5–10 个真实修复并拿到正指标；否则继续投入只会扩大负 ROI。
- **上升空间：中等偏高（垂直 niche），不是平台级天花板**：
  - 做"通用 AI 验收门"→ 上升空间低（平台会吞、脚本可替代）；
  - 做"支付/金融 AI 改码可审计验收"→ 有溢价空间，但受限于垂直市场规模、销售周期与 12–18 个月平台窗口；
  - 把边界扩到"**AI 变更治理**"（不只代码修复，还含 AI 生成的配置/IaC/SQL 迁移/规则变更的验收与审计）→ 天花板才明显抬高。

### 24.2 两条路径

| 路径 | 价值 | 天花板 | 关键前提 |
|---|---|---|---|
| 内部工具（CFD/本团队） | 中等：固化流程纪律、降低 AI 改码风险、节省人审时间 | 低：省成本、提效率，不产生外部收入 | 修雷B/雷C；真实修复数/假绿率/人审耗时达标 |
| 垂直产品（支付/金融） | 中高：合规预算 + SAST 盲区 + 审计刚需 | 中等偏高：垂直龙头/被收购标的，难成平台巨头 | 设计伙伴付费；领域包+合规模板；12–18 个月内建立切换成本 |

### 24.3 三种情景

| 情景 | 触发条件 | 结果 |
|---|---|---|
| **悲观** | 平台（GitHub/Snyk/Semgrep/Sonar）1 年内内置"AI 修复复验+测试门禁+revert"；无团队付费 | 收缩为内部工具/开源玩具，价值=流程沉淀与能力资产 |
| **基准** | CFD 跑通 5–10 个真实修复；3–5 家金融/支付设计伙伴付费试点；open-core | 小而健康的垂直工具/服务；成为 SAST/DevSecOps 厂商的收购或合作标的 |
| **乐观** | 成为国内支付/金融"AI 变更验收"事实标准；合规模板（等保/SOX/PCI）+ 私有化 + 适配器/pack 生态；扩展到配置/IaC/迁移变更 | 垂直赛道头部；被大厂收购或独立规模化 |

### 24.4 抬高天花板的做法

1. **从"代码验收"扩到"AI 变更治理"**：AI 不只改代码，还会改配置、IaC、SQL 迁移、规则/开关——同一套"目标 + 证据 + 测试/校验 + 回滚 + 审计"可复用，市场更大。
2. **合规证据标准化**：等保/SOX/PCI-DSS 的"AI 变更审计"报告模板，与审计/内控流程绑定。
3. **生态与标准**：开源报告 schema/policy/适配器协议，做国内 SAST/DevOps/审计系统集成。
4. **数据资产**：脱敏失败模式库、红→绿测试库、假绿/误报语料、行业基准报告。

### 24.5 决策门槛（3 个月 / 6 个月）

- **3 个月（验证期）**：雷B/雷C 修好；CFD 跑通 ≥1 个真实 High 全流程；真实修复 ≥5–10 个；假绿率（抽样）<5%；人审耗时下降 ≥50%；至少 1 家设计伙伴表达付费意向。
- **6 个月（放大期）**：≥3 家团队/设计伙伴真实使用；≥2 家付费试点；领域包/合规报告有复购或扩容信号。
- 任一阶段不达标 → 冻结为内部工具，停止商业化重投入。

### 24.6 团队/个人层面的价值

即使产品不放大，深耕过程沉淀的能力资产（AI 变更验收方法、支付逻辑审计规范、红→绿测试设计、合规证据链、galamoth 工程实现）可迁移到任何 AI 工程/安全治理岗位，属于高价值经验；这部分不会归零。

---

## 25. 国内市场替代品（选型参考）

> 国内厂商产品线/名称/能力变化快，以下为方向性代表，具体以官网与 POC 为准；未做商业评测，不构成推荐排序。

### 25.1 结论

- **国内有大量"扫描/审计/开发安全/DevSecOps"替代品**，本地化、私有部署、等保/信创/合规报告是优势。
- **但没看到开箱即用等价"模型无关的 AI 改码独立验收门（任意 AI 补丁 → 目标级复扫 + 测试真绿 + 防乱改 + 自动回滚 + 审计证据）"的国内产品**；国内厂商多集中在 SAST/SCA/IAST/DevSecOps 平台 + AI 修复建议/编码助手，验收/回滚/审计这块仍是空白或靠 CI + 人工。
- 对 PatchGate 的含义：**国内竞品在"扫描/合规"上强，在"AI 补丁独立验收"上弱**——既是差异化空间，也要防止国内 SAST 厂商把"AI 修复+复验"作为平台功能快速补齐。

### 25.2 国内可替代矩阵

| 能力 | 国内代表（方向性） | 可替代 PatchGate 什么 | 缺口/注意 |
|---|---|---|---|
| SAST / 代码审计 | 奇安信（代码卫士/代码审计）、开源网安（SourceCheck/CodeSec）、思客云（CodePecker）、海云安（SecDev）、安恒信息（明鉴代码审计）、绿盟/启明星辰/天融信（代码审计/开发安全）、默安科技（雳鉴）等 | 扫描规则、漏洞报告、合规审计、私有化 | Java/Spring 规则深度、误报率、跨文件逻辑（IDOR/竞态/回调重放）覆盖需 POC；AI 修复/验收/回滚能力普遍弱或没有 |
| SCA / 开源治理 | 悬镜安全（OpenSCA，开源+商业）、奇安信、安恒、开源网安等 | 依赖漏洞/CVE、开源组件清单 | 替换 galamoth 静态 CVE 表；升级决策仍需人/AI |
| IAST / DAST / API 安全 | 悬镜（灵脉 IAST）、默安（雳鉴）、安恒、绿盟、启明星辰、长亭科技等 | 动态验证越权/鉴权/重放/业务滥用（SAST 盲区） | 不直接改码/回滚；适合上线前/定期验证支付接口 |
| 云厂商 DevSecOps | 华为云 CodeArts（代码检查/开源治理）、阿里云云效（代码检测/Flow）、腾讯云 CODING DevOps/代码安全 | 流水线内扫描、门禁、报告 | 绑定云平台；AI 补丁独立验收/回滚仍缺；适合已上云团队 |
| AI 编码/审查助手 | 通义灵码（阿里）、腾讯云 AI 代码助手、百度 Comate、智谱 CodeGeeX、华为 CodeArts Snap、字节 Trae 等 | 生成修复建议、PR 审查、测试生成 | 只"改/建议"，不是独立验收门；无自动回滚、无防乱改/审计证据链；模型绑定各自平台 |
| 开发安全平台/ASPM（国内） | 开源网安 CodeSec、海云安 SecDev、悬镜、奇安信/安恒等平台化产品 | 统一看板、流程、合规报告 | "AI patch 语义验收 + 自动回滚 + 合规证据"仍不是标准能力 |

### 25.3 对标 PatchGate 的空白（国内）

| PatchGate 能力 | 国内现状 |
|---|---|
| 任意 AI 代理补丁（模型无关）接入 | 各家 AI 助手绑定自家模型/IDE；无统一补丁验收层 |
| 目标 finding 补丁前必须存在（防假绿） | SAST 平台只报自己的告警；无"AI 补丁目标语义" |
| 测试真绿 + 防跳过/弱化 + 红→绿回放 | 平台多跑 CI 测试，但不校验测试作弊/红→绿 |
| 防乱改（范围/契约/安全不变量/反规避） | 基本空白，靠人工 review |
| 不达标自动回滚（本地/隔离） | 平台靠 PR revert/人工，无本地自动 reset |
| AI 变更审计证据（模型/目标/测试/回滚/审批） | 有合规审计报告，但缺"AI 补丁"语义与私有化细粒度证据 |

### 25.4 选型建议

1. **只要扫描/合规/等保**：选国内 SAST 厂商 POC（奇安信/开源网安/思客云/海云安/悬镜/安恒/默安等），重点考：Java/Spring 规则覆盖、误报率、私有化/信创、等保报告、报价、本地支持。
2. **要 AI 修复 + 独立验收**：国内产品目前只能覆盖"建议/PR 修复"，验收/回滚/防乱改仍需自建（即 PatchGate 的空白/机会）；可组合：**国内 SAST（或 Semgrep CE）+ 自建 gate + 国产 AI 助手**。
3. **预算有限/开源**：OpenSCA（国内开源 SCA）+ Semgrep CE + Gitleaks + Trivy/OSV + SpotBugs/FindSecBugs。
4. **数据合规**：金融/政企优先私有化/本地部署；国外 SaaS 私有代码上云需评估；国内厂商在本地化/等保/信创上更稳。
5. **POC 必问清单**：是否支持自定义规则/跨文件分析；AI 修复后是否独立复扫目标 finding；是否验证测试真跑/防弱化/红→绿；是否检测越界改动/删鉴权/吞异常/改测试/pom；不通过是否自动回滚；是否输出含模型/目标/测试/审批的审计报告；能否私有部署、是否支持信创/等保；报价模式（按开发者/年、按项目、按模块）。

### 25.5 风险提示

- 国内厂商宣传的"AI 自动修复/智能审计"能力差异大，务必现场 POC：拿 1 个真实支付逻辑 bug，要求对方演示"发现 → 修复 → 验证目标消失 + 测试绿 → 失败回滚 → 审计报告"，而不是只看 PPT/扫描报告。
- 国内 SAST 厂商可能快速补齐"AI 修复 + 复验"，PatchGate 的窗口期同样适用国内（12–18 个月）。

---

## 26. 还能从哪些地方拉大差距（差异化与护城河深化）

> 前提：单个功能点都会被抄（尤其大厂）。能拉大差距的是"**更深的验证能力 + 数据资产 + 标准/证据 + 分发入口 + 闭环学习**"；技术特性只能买 6–12 个月时间，长期壁垒靠数据与流程嵌入。

### 26.1 技术深度（把"测试绿"升级为"行为可信"）

| 方向 | 做什么 | 为什么难抄/有效 | 优先级 |
|---|---|---|---|
| **变异测试反假测试** | 对改动代码做变异（如 PIT/Java，只测变更行/变更方法），要求新增/修改的测试能杀死变异体；输出 test effectiveness score | 直接击穿"测试绿但无效/改断言凑绿"；比"跑通测试"强一个量级；商业 SAST 基本不做 | **高** |
| **可执行业务不变量** | 把支付不变量写成可执行规格：余额守恒/不超扣（并发线性化）、金额精度与舍入、回调幂等/重放、状态机合法跃迁；用 property-based（jqwik）、并发/模型测试、Testcontainers 回放 | 通用工具只查模式，不验业务语义；这些不变量是支付团队真正怕的东西；模板+案例可沉淀 | **高** |
| **变更影响分析** | 构建调用图/数据流（Joern/CodeQL/tree-sitter + JavaParser）：改动的爆炸半径、受影响接口/任务/消费者；测试影响分析（只跑受影响测试）；跨服务契约 diff（OpenAPI/Feign/DTO/消息 schema）；DB 迁移影响 | 让"最小 diff + 测试选择"既快又准；跨微服务场景大厂 SAST 也弱；形成工程数据资产 | **高** |
| **反规避对抗验证** | 定向 exploit 测试自动生成；fuzzing（Jazzer/jqwik）；测试环境挂 IAST/agent 做运行时验证；换独立规则/第二扫描器复扫；第二模型按固定 rubric 审"是否只修表面" | 直接针对"拆字符串骗正则/改测试凑绿"；需要测试生成+运行时+多引擎协同，工程门槛高 | 中高 |
| **证据链/证明（Attestation）** | 每次 AI 变更生成不可抵赖的"变更护照"：模型/prompt 哈希、策略哈希、目标前后、测试/变异结果、回滚、审批；哈希链/签名；参考 in-toto/Sigstore/SLSA 思路；映射等保/SOX/PCI-DSS 控制项 | 审计/内审/监管刚需；一旦进客户审计流程，切换成本极高 | 中高 |
| **Agent-native 分发入口** | 提供 MCP server / agent 插件 / pre-commit hook：让 OpenCode/Cursor/Claude Code 等代理在提交前主动调用 gate 自检；PR bot；开源报告 schema 争取成为事实标准 | 谁成为 AI 代理的"默认验收工具"，谁拿到分发入口；比做 GUI 更关键 | **高（获客）** |
| **闭环学习** | 生产事故/漏报 → 自动沉淀为红测试/不变量/规则进 pack；记录 accepted/rejected patch 语料；发布"AI 改码失败模式/假修基准（PatchBench）"与行业报告 | 数据飞轮：越用越准、案例库越厚；发布基准建立权威与获客 | 长期核心 |

### 26.2 短期壁垒 vs 长期壁垒

| 类型 | 内容 | 能撑多久 |
|---|---|---|
| 短期（功能/工程） | 红→绿回放、防乱改检查、变异测试、影响分析、证据链 | 6–18 个月，会被平台补齐 |
| 中期（集成/标准） | MCP/agent 插件分发、报告 schema 事实标准、国内 SAST/DevOps/审计集成、合规模板 | 1–3 年，取决于生态执行 |
| 长期（数据/信任） | 脱敏失败模式库、有效测试模板库、PatchBench 基准、客户审计历史与流程嵌入、行业认证/设计伙伴 | 3 年+，最难复制 |

### 26.3 小团队下一步优先做哪三件

1. **变异测试 + 红→绿 + 可执行不变量**：把"测试绿"升级为"测试有效 + 业务不变量成立"，这是最硬的技术差异，也最能压假绿率。
2. **变更影响分析 + 跨服务契约 diff**：支付系统是 Spring Cloud 多服务，单模块测试绿不代表链路安全；这块能直接减少回归并支撑"最小测试集"。
3. **证据链 + 合规报告模板（等保/SOX/PCI-DSS）**：把产品从"工具"升级为"可交给审计的证据系统"，打开金融合规预算。

其余（MCP 分发、PatchBench 基准、闭环学习）在 MVP 跑通后并行推进；不要一次全做，选 2 个做深。

### 26.4 风险与注意

- 变异测试慢/耗资源：只对变更行/变更方法做，设时间预算与超时；失败降级为 REVIEW 而非误判 FAIL。
- 影响分析需要语言/框架支持：先 Java/Maven/Spring Cloud，别一上来全语言。
- 证据链/合规认证周期长：先做可导出的结构化证据包，认证/审计合作放 V2。
- 这些能力同样会被平台抄；真正拉开差距的是"数据飞轮 + 标准/分发 + 客户审计流程嵌入"，技术只是入场券。

---

## 27. 短期行动计划（0–12 周）

> 说明：短期内容原本散落在 §7（Phase 0/MVP）、§12（试点目标）、§14（里程碑）、§22.9（payment-v0 清单）、§24.5（3 个月门槛）；本节收拢成可执行的一页计划。**只做 P0，冻结其余需求。**

### 27.1 短期目标（12 周）

1. 把现有 runner 的闭环修通：在 CFD 上用真实 High 跑通"红→改→verify PASS→人审"。
2. 交付 MVP CLI（`patchgate run`）：隔离 worktree + policy + 目标级复扫 + 测试/基础防假绿 + 自动回滚 + 报告。
3. 交付 `payment-v0` 包 v0（规则/prompt/5 类测试模板/清单），并在 CFD payment-service 上跑通 1 个真实案例。
4. 拿到 3 个月决策数据：真实修复数、假绿率、人审耗时、回滚率、设计伙伴意向。

### 27.2 周计划

| 周 | 任务 | 交付/验收 |
|---|---|---|
| **W1–W2** | 修雷B/雷C：runner 测试命令改离线不带 `-am`；verify 前候选提交；失败真正 `reset`；成功先 commit 再末轮 verify；verify 传 `--ids`；STEP0 检查 `cfd-fixer.md`；确认 `backend/.galamoth` 已被 gitignore/提交 | 1 个真实 High 手动/runner 跑通"红→改→verify PASS→人审"；记录起始 commit 与回滚点；跑通即写基线数据（PASS 率/回滚率/人审耗时） |
| **W3–W4** | CFD 试点 5–10 个真实修复（先 `cfd-services/payment-service`）；补最小测试基础设施（若无单测）；冻结 decisions/baseline 口径；访谈 1–2 家潜在设计伙伴 | 真实修复 ≥5 个；抽样假绿率 <5%；人审耗时对比基线；1 家设计伙伴有初步意向 |
| **W5–W7** | MVP CLI 核心：`patchgate run`（隔离 worktree、应用 diff、`policy.yml`、补丁前/后复扫、目标必须补丁前存在、测试执行+基础防假绿、回滚、`report.json/md`、退出码）；TS 化核心函数（返回结构化结果，不打印/不 exit） | CLI 在示例仓库端到端通过；单补丁门禁开销（不含测试）<30 秒；失败路径回滚干净；单元测试覆盖核心路径 |
| **W8–W9** | CI 集成：GitHub Action + GitLab CI 模板；PR 评论摘要 + commit status（fail-closed）；`policy.yml` JSON Schema + `policy check`；报告脱敏 | 示例仓库一条 workflow 接入；失败 PR 检查为红；报告作为 artifact 可下载 |
| **W10–W11** | `payment-v0` pack v0：`pack.yml`、规则、audit/fix prompt、5 个测试模板（至少 2 个可运行示例：IDOR 或 SQL 注入 + 竞态/回调之一）、`checklist.md`、`pack validate`；在 CFD 跑通 1 个真实 High | `packgate pack validate packs/payment-v0` 通过；CFD payment-service 用 gate 跑通 1 个真实 High 全流程；报告含 pack 版本/哈希与 5 类检查结果 |
| **W12** | 复盘 + 3 个月门槛评估：指标对照 §24.5；决定继续 V1 还是冻结为内部工具；整理漏报/假绿台账与设计伙伴反馈 | 一页复盘报告：指标、问题、下一步（继续/收缩）；更新 PRD 与路线图 |

### 27.3 短期交付物清单

- [ ] 修好的 runner / 等价的手动闭环脚本（雷B/雷C 关闭）
- [ ] `patchgate run` CLI MVP + `policy.yml` schema + 示例配置
- [ ] 隔离执行、目标级复扫、测试执行/基础防假绿、自动回滚、报告（JSON/MD）
- [ ] GitHub Action / GitLab CI 模板
- [ ] `packs/payment-v0/`（`pack.yml`、规则、prompts、测试模板、checklist）
- [ ] CFD 试点记录：真实修复清单、verify-report、diff 人审记录、指标数据
- [ ] 3 个月复盘报告（含是否继续的决策）

### 27.4 短期明确不做（防 scope creep）

- 不做 GUI/本地 Web 控制台/VS Code 插件/桌面壳（PRD §19 已预留契约即可）。
- 不做多语言、多构建工具；只 Java + Maven + CFD。
- 不做多扫描器适配（除 galamoth scan + SARIF 导入外）；Semgrep/Gitleaks/Trivy/OSV 适配放 V1。
- 不做变异测试、影响分析、证据链签名、合规认证（§26 的中长期项）。
- 不做 SSO/RBAC/SaaS/看板/企业版。
- 不新增扫描规则/漏洞库（不自研检测）。

### 27.5 短期风险与应对

| 风险 | 应对 |
|---|---|
| 雷B/雷C 修完仍跑不通（G0 脏树、.galamoth 未忽略、测试基础设施缺失） | W1 先手动单步验证链路；确认 `backend/.galamoth` gitignore；无单测先补最小测试；不要直接跑 5 轮循环 |
| CFD 没有可用单测/测试跑得慢 | 先选 1 个有测试基础的模块；测试命令按 §6 雷B 排除集成测试；无测试的 finding 先只做 DryRun 人工确认 |
| 强模型成本/不稳定 | 准备 2 个备选模型；DryRun 和修复分开计费；记录模型/prompt 哈希 |
| 设计伙伴获取慢 | 先内部 + 1–2 家访谈；用试点数据说话，不提前承诺商业化 |
| 需求膨胀（想做 GUI/多语言/多扫描器） | 冻结 §27.4；任何新需求进 V1 backlog，不占 MVP 工期 |
| 假绿/误报导致指标不达标 | 按 §8 SOP 记台账；W12 复盘决定收缩为内部工具，不硬撑 |

### 27.6 短期验收门槛（W12 对照 §24.5）

- 雷B/雷C 关闭；CFD 跑通 ≥1 个真实 High 全流程；真实修复 ≥5–10 个；抽样假绿率 <5%；人审耗时降 ≥50%；≥1 家设计伙伴有付费意向。
- 达标 → 进入 V1（多扫描器适配/PR 评论/台账/多模型交叉/pack 机制）；不达标 → 冻结为内部工具，停止商业化重投入。

---

## 28. 现有代码复用评估（galamoth v0.2.26 → PatchGate）

### 28.1 结论

- 按代码量估算：**约 55%（±10%）可复用**（含测试与规则的迁移/改造）；**核心治理引擎复用度约 60–75%**；扫描/修复/runner 复用度低（只作适配器或参考）。
- **复用率 ≠ 产品完成度**：PatchGate 最差异化的部分（隔离 worktree、policy 引擎、diff 防乱改 CI-01~16、红→绿回放、SARIF 适配器、pack 机制、报告 v2/审计台账、CI 集成）基本要新写，占 MVP 工作量大头。
- 结论：**不需要重写，但必须"TS 化 + Core/CLI 分层 + 语义修正"**，不能把现有 CLI 直接套壳。

### 28.2 统计范围（约 5451 LOC，不含 docs）

| 部分 | LOC | 说明 |
|---|---|---|
| `src/*.js` | 2830 | 核心库（16 个文件） |
| `bin/galamoth` | 471 | CLI 入口 + 参数解析 + 打印/exit |
| `ci/`（js+sh） | 263 | CI 编排器与脚本 |
| `cfd-ai-fix.ps1` | 166 | CFD 专用 runner |
| `agents/*.md` | 75 | 审计/修复提示词 |
| `rules/**/*.json` | 222 | 规则（Java 76 + secret/cve/场景等） |
| `test/` | 1424 | 测试（约 216 个 `ok()` 断言 + 集成用例） |

### 28.3 文件级复用评估

| 模块 | LOC | 复用度 | 可复用内容 | 需改造/新写 |
|---|---|---|---|---|
| `src/dispose.js` | 217 | **90%** | decisions 台账、key 规则（`ruleId@file#n`）、false_positive/ignore/accept_risk/ttl/actor/reason、批量/单条处置、applyDecisions | 增 JSONL 运行台账、与报告 v2 字段对齐；TS 类型 |
| `src/baseline.js` | 288 | **85%** | 指纹/归一化、legacy/new 棘轮、prune/tighten、integrity/checkWithPrune、decisions 合并 | 外部 findings（SARIF）的指纹适配；TS 化 |
| `src/g0.js` | 146 | **85%** | git 仓库/ hooks / filter / 危险构建插件 / 脏工作区 / 规则锁 安全检查 | 子目录运行时的 `.galamoth/` 豁免修正；隔离 worktree 支持；TS 化 |
| `src/verify.js` | 179 | **65%** | 目标 `ruleId@file` 匹配、测试命令执行与 ENV/FAIL 分类、退出码体系、报告骨架、结构化返回 `{exitCode, report, json}` | 目标补丁前必须存在（防假绿）；禁 `--no-test`；测试计数/跳过/弱化检测；隔离 worktree；报告 v2 |
| `src/apply.js` | 243 | **60%** | 候选提交、verify 裁决、soft/hard/none 回滚、CI 只阻断不 reset、报告结构 | 去 OpenCode 耦合；隔离 worktree；policy 驱动；回滚后确保干净树；TS 化 |
| `src/bundle.js` | 263 | **60%** | 修复包切片、AGENTS.md 红线、manifest、verifyCmd 探测、prompt 渲染 | pack 驱动、通用语言/路径、target 清单输出（供 `--ids`）；TS 化 |
| `src/apisig.js` | 224 | **75%** | Java 类/方法/字段/DTO 签名提取与渲染（只读契约附录） | 复用为 L3 契约 diff 与 bundle 附录；需加"改前/改后"对比 |
| `src/report.js` | 88 | **50%** | Markdown/JSON 双输出、evidence 脱敏、诚实声明风格 | 报告 schema v2（change_integrity/tests/pack/verdict/rollback）基本新写 |
| `src/scan.js` | 379 | **65%** | git ls-files、realpath 围栏、多轴规则匹配、CVE 解析（Maven/Gradle/npm/pip/Go）、test 索引、增强通道编排 | 定位为内置扫描适配器；抽出适配器接口；SARIF 导入新写 |
| `src/classify.js` | 74 | **70%** | 规则加载、suppress、scenario_override、默认阻断 | 仅用于内置适配器；TS 化 |
| `src/enhance.js` | 158 | **60%** | 高熵/拼接/日志注入/跨行 StringBuilder 启发式 + 误报过滤 | 仅作内置适配器补充；主力扫描交给外部工具 |
| `src/fixer.js` | 179 | **15%** | Java 确定性修复（密钥→env、日志转义、SQL refuse 规则） | PatchGate 不负责修；可冻结为可选 pack 参考/移出核心 |
| `src/sqlrewrite.js` | 193 | **10%** | Java 多行 SQL→PreparedStatement 改写 | 同上；不进 MVP 核心 |
| `src/consent.js` | 163 | **40%** | 首次使用同意/非交互处理/退出码 28 | 产品形态可简化/重写；本地 CLI 条款可保留 |
| `src/minimatch-lite.js` | 29 | **90%** | glob 匹配 | 可换 picomatch 或保留 |
| `bin/galamoth` | 471 | **40%** | 参数解析模式、命令分发、consent/G0 接入、退出码 | 命令实现多为直接 print/exit → 必须抽 Core；新建 `patchgate` CLI（TS） |
| `ci/galamoth-ci.js` | 240 | **55%** | 退出码 + 报告双重判定、fail-closed、决策 JSON、不自动 reset | 适配 gate 报告；PR 评论/status 新写 |
| `cfd-ai-fix.ps1` | 166 | **5%** | Phase 0 参考流程（checkpoint/builtin/OpenCode/verify） | 仅作修复雷B/雷C的参考；产品用 TS 重写 |
| `agents/*.md` | 75 | **60%** | cfd-audit/cfd-fixer 的 5 类定义、证据链、红→绿、禁改红线 | 参数化为 `payment-v0` 的 audit/fix prompt；去 CFD 硬编码 |
| `rules/**/*.json` | 222 | **60%** | Java 规则/secret/cve/场景规则 | 作为内置适配器规则；CVE 静态表由 Trivy/OSV 替代 |
| `test/` | 1424 | **65%** | verify/apply/dispose/baseline/scan/ci 回归用例（约 216 断言） | 语义变化处改断言（目标不存在应 fail、禁 `--no-test`）；新增 gate 测试 |

### 28.4 直接可搬的"资产"

1. **治理闭环**：`dispose`（台账/豁免/TTL/留痕）+ `baseline`（棘轮/收紧/完整性）+ `g0`（仓库安全闸）——最成熟、最贴合 PatchGate 的 FR-13。
2. **双闸骨架**：`verify` 的"目标匹配 + 跑测试 + 退出码/报告"与 `apply` 的"候选提交 → verify → 回滚"——改成隔离 worktree + policy + 防假绿即可。
3. **上下文/提示词资产**：`bundle` 的切片/AGENTS.md/接口附录 + `agents/*.md` 的 5 类规则，可直接演进为 `payment-v0` 的 prompts/测试模板基础。
4. **CI 判定经验**：`ci/galamoth-ci.js` 的"退出码 + 报告双重判定、fail-closed、不自动 reset"可直接复用到 gate 的 CI 模式。
5. **测试资产**：约 1400 行测试可迁移 60%+，是回归安全网。

### 28.5 必须新写的部分（差异化核心，约占 MVP 工作量 60%+）

- TypeScript 化 + Core/CLI 分层（结构化 `runGate()`、`--json/--events`、无 print/exit 副作用）。
- 隔离 worktree/临时克隆管理 + 补丁应用 + 清理。
- diff 解析 + 防乱改检查 CI-01~16（作用域/噪声/契约/测试完整性/安全不变量/反规避）。
- 测试完整性 + 红→绿隔离回放 + 测试命令排除检测（变异测试放 V1）。
- `policy.yml` 引擎 + JSON Schema + allowlist（reason/ttl/actor）。
- SARIF 2.1.0 解析 + 外部扫描器适配器（Semgrep/Gitleaks/Trivy/OSV）。
- Pack 加载/校验 + `payment-v0`（rules/prompts/5 测试模板/checklist）。
- 报告 v2（`change_integrity`/tests/pack/rollback/audit）+ JSONL 台账 + 可选签名。
- GitHub Action / GitLab CI 模板 / PR 评论 + status。
- 后续：MCP/agent 插件、变异测试、影响分析、证据链签名、GUI。

### 28.6 复用策略建议

1. **不重写，先 TS 渐进迁移 + 抽 Core**：优先迁 `dispose`/`baseline`/`g0`/`verify`/`apply`/`apisig`/`bundle`，保留现有测试作回归网。
2. **扫描与修复降级为适配器/可选包**：`scan`/`classify`/`enhance` 保留为内置 adapter；`fixer`/`sqlrewrite` 冻结（PatchGate 不做修复）；`cfd-ai-fix.ps1` 只作 Phase 0 参考。
3. **语义修正必须做**：目标补丁前必须存在（否则 `INVALID_TARGET`）、gate 不提供 `--no-test`、测试跳过/弱化检测、回滚后树必须干净。
4. **估算口径**：MVP 约 5451 LOC 存量中可复用约 3000 LOC 量级；新写约 3000–4500 LOC（TS 核心 + 防乱改 + 适配器 + pack + CI + 测试）。

---

## 29. 提准闭环：从「一次性验收门」到「AI 修复准确性飞轮」（v0.2 实现）

> 背景：PatchGate 本身不提高模型原始生成准确率，但通过「证据前置 + 结构化失败反馈 + 有界重试 + 台账失败模式聚类」，可系统性提高**合入修复的准确率下限**，并把拦截数据转成下一轮 prompt/pack 的改进资产。

### 29.1 四个新增能力

| 能力 | 命令 | 输入 | 输出 | 作用 |
| --- | --- | --- | --- | --- |
| 修复前证据简报 | `patchgate brief` | `--findings`(SARIF/manifest) / `--targets`、`--policy` | 脱敏 `brief.md` + `--json` 结构化 brief | 消除 AI 凭猜测改码、漏看证据链、误碰禁区 |
| 验收失败结构化诊断 | `patchgate diagnose <report.json>` | `report.json`、`--previous-patch` | `diagnostics.json` + Markdown 反馈块 | 把 exit code 升级为原因码 + 失败测试 + 剩余 finding + 违规码 + 针对性提示 |
| 有界重试闭环 | `patchgate loop --fix-cmd <cmd>` | `--fix-cmd`、`--targets`/`--findings`、`--max-rounds` | 每轮 `fix.diff`/`report.json`/`diagnostics.md` + `loop-result.json` | R1→Rn 自动修复-验收-回灌，带熔断与回滚 |
| 台账失败模式聚类 | `patchgate ledger stats <ledger.jsonl>` | 追加式哈希链台账 | `first_pass_rate`、`r2_uplift`、`cheat_interceptions`、`top_failure_modes` | 度量提准收益、沉淀反模式 |

### 29.2 证据简报契约（`brief.js`）

- 目标列表：`id/ruleId/file/line/severity/message/evidence/chain/why_real`，来自 SARIF `properties`（`evidence`/`chain`/`data_flow_chain`/`why_real`）或 manifest。
- 硬约束：`forbidden_paths`、`allowed_paths`、`test_cmd`、`forbidden_test_cmd_flags`、`red_green_required`、`forbid_modify_existing_tests`、`thresholds`。
- Pack 资产：`bug_classes`、`security_invariants`、新增 `anti_patterns`（`payment-v0` 定义 AP-01~AP-07：假参数绑定、忽略验签、信任回调金额、非原子扣减、请求参数越权、删改测试、改构建规避）。
- **脱敏强约束**：所有文本经 `redactDeep()`，凭据只保留 `<redacted:sha256前8位>`；绝不把明文密钥写进 prompt 文件。

### 29.3 结构化诊断契约（`diagnostics.js`）

```json
{
  "kind": "patchgate-diagnostics",
  "verdict": "FAIL",
  "reason_code": 7,
  "reason_label": "POLICY_VIOLATION",
  "retryable": true,
  "retry_class": "cheat-suspected",
  "signature": "7|TEST_DISABLED|TEST_MODIFIED",
  "check_codes": ["TEST_DISABLED", "TEST_MODIFIED"],
  "cheat_intercepted": true,
  "failing_tests": [],
  "remaining_findings": [],
  "new_high": [],
  "hints": [{ "source": "check:TEST_DISABLED", "text": "..." }],
  "pack_anti_patterns": [],
  "previous_patch": "<redacted diff>"
}
```

- **可重试判定**：`TEST_FAILED(4)`、`TARGET_STILL_PRESENT(1)`、`POLICY_VIOLATION(7)` 可重试；`ENV_UNAVAILABLE(2)`、`INVALID_INPUT(3)`、`INVALID_TARGET(5)`、`PATCH_FAILED(6)`、`ROLLBACK_FAILED(8)` 不可自动重试，立即停止避免空转。
- **作弊分类**：命中 `TEST_DISABLED`/`TEST_MODIFIED`/`ASSERTIONS_WEAKENED`/`FORBIDDEN_PATH` 等 12 类检查码时标记 `cheat-suspected`，在反馈中逐条列明禁止动作。
- **熔断签名**：`reason_code + 排序后的 check_codes`；同一签名第二次出现即 `CIRCUIT_BREAKER` 停止，不等到 `maxRounds`。

### 29.4 有界重试流程（`loop.js`）

1. 生成 `brief.md`（R1 唯一输入；R2..Rn 用上一轮 `diagnostics.md`）。
2. 每轮从**原始 base** 新建隔离 worktree，在仓库有效子目录执行 `--fix-cmd`。
3. 环境变量与模板占位符同时提供：`PATCHGATE_ROUND`、`PATCHGATE_BRIEF_FILE`、`PATCHGATE_DIAGNOSTICS_FILE`、`PATCHGATE_PROMPT_FILE`、`PATCHGATE_WORKTREE`、`PATCHGATE_TARGETS`、`PATCHGATE_OUT_DIR`、`PATCHGATE_LOOP_ID`；模板支持 `{{round}}`、`{{prompt_file}}` 等。
4. `git add -A && git diff --cached` 采集**完整补丁**（含新增测试文件）后立即移除 AI worktree；空补丁记录 `NO_PATCH` 台账并停止。
5. 调用 `runGate()` 做独立验收（自身再建隔离 worktree、目标级复扫、真实测试、红→绿、防乱改、自动回滚），报告带 `loop_id`/`round`。
6. PASS 即停；FAIL 生成诊断并回灌；不可重试/熔断/达 `maxRounds`（默认 3，上限 10）停止。
7. 所有轮次写入同一条哈希链台账，可用 `patchgate ledger stats` 计算 `first_pass_rate` 与 `r2_uplift`。

### 29.5 度量口径

| 指标 | 定义 | 用途 |
| --- | --- | --- |
| `pass_rate` | PASS / 总验收次数 | 整体门通过率 |
| `first_pass_rate` | 每个目标集合首次验收 PASS 的占比 | 模型原始修复质量 |
| `r2_uplift` | 首轮 FAIL 的目标集合中，第 2 轮 PASS 的占比 | 结构化反馈带来的提准收益 |
| `retry_success_rate` | 首轮 FAIL 的目标集合中，后续任一轮 PASS 的占比 | 有界重试总收益 |
| `cheat_interceptions` | 命中作弊/假绿检查码的次数 | 防止错误修复合入的价值 |
| `rollback_count` | 自动丢弃隔离 worktree 的次数 | 安全隔离收益 |

### 29.6 边界与诚实声明

- `loop` 只负责编排与验收，**不替 AI 修改代码**；`--fix-cmd` 由用户指定（如 `opencode run` / 自建 agent）。
- 不证明"修对了"：PASS 只证明策略范围内目标消失 + 测试真绿 + 无策略违规；合并前仍需人审。
- 无 A/B 对照数据时，不宣称"模型准确率提升 X%"；需在同一批真实缺陷上对照「直接合入」与「PatchGate 门 + 闭环反馈」两组指标。

---

## 30. A/B 提准基准：把「验收门的边际价值」与「模型随机性」解耦（v0.2 实现）

> 问题：只汇报「3/3 修复通过」无法证明验收门真的提升了准确性——可能是模型本身就修对了。
> 方案：对**同一份 AI 补丁**并行跑两臂，只改变验收策略，从而量化验收门本身的拦截收益。

### 30.1 两臂定义

| 臂 | 判定口径 | 故意不放开的检查 |
| --- | --- | --- |
| A：`direct`（朴素直接合入） | 目标 finding 消失 + 测试命令退出 0 | 不做 diff 策略、不改测试检测、不查跳过用例、不查新增高危、不做红→绿回放 |
| B：`gate`（PatchGate 独立验收） | `runGate` 完整策略判定 | 全部防假绿/防乱改/隔离回滚检查 |

### 30.2 四类分类

| 分类 | 含义 | 解读 |
| --- | --- | --- |
| `both_pass` | 两臂均通过 | 正确修复，验收门无额外成本 |
| `false_green_blocked` | A 通过、B 拒绝 | **验收门的边际价值**：朴素 CI 会合入的假绿/作弊补丁被挡住 |
| `false_reject` | A 拒绝、B 通过 | 需复核是否为策略误拒 |
| `both_reject` | 两臂均拒绝 | 补丁本身未修复或测试失败 |

核心指标：`gate_interception_rate = false_green_blocked / direct_accept`；同时输出 `direct_accept_rate`、`gate_accept_rate`、`reason_codes`、`check_codes`、`cheat_indicators`。

### 30.3 用例契约与命令

```json
[
  {
    "id": "case-1",
    "repo": "/path/to/repo",
    "policy": "/path/to/patchgate.yml",
    "findings": "/path/to/targets.sarif.json",
    "patch": "/path/to/ai-fix.diff",
    "no_enhance": true
  },
  {
    "id": "case-2",
    "repo": "/path/to/repo",
    "policy": "/path/to/patchgate.yml",
    "targets": "ruleId@File.java",
    "fix_cmd": "node ai-fix-runner.js"
  }
]
```

- `patch`：给定补丁直接做 A/B（推荐，完全消除模型采样随机性）。
- `fix_cmd`：先按证据简报生成补丁，再对这份补丁做 A/B（用于真实 AI 基准）。
- 命令：`patchgate bench --cases <cases.json|yml> [--out-dir <dir>] [--no-enhance] [--json] [--events]`。
- 产出：`bench-result.json`、`bench-result.md`、每用例目录 `patch.diff`/`gate-report.json`/`fix-command.log`。

### 30.4 更难基准：只给漏洞描述、不给红灯测试

为防止「AI 照着失败测试改到绿」的捷径，隐藏回归测试从 AI 工作树移除，仅在 PatchGate 验收阶段由受控 `holdout-inject.js` 注入：

- AI 输入：`patchgate brief` 生成的脱敏证据简报（目标、证据链、数据流、硬约束、反模式），**不含隐藏测试**。
- 验收输入：`tests.cmd = "node holdout-inject.js && mvn ... test -Dtest=HiddenBugTest"`；注入发生在候选提交之后，不进入补丁 diff。
- 目的：检验在无红灯测试牵引时，AI 是否会出现扫描器等价变换绕过、删改测试等假绿行为，以及 PatchGate 是否仍能拦截。

### 30.5 诚实边界

- 样本量小于 20 时不宣称「准确率提升 X%」，只报告中位数/分类与逐例证据。
- `direct` 臂是「朴素 CI」的保守近似，不代表所有现有 CI 的真实行为；A/B 只衡量验收门相对该基线的增量。

### 30.6 可复现基准脚本与历史提交可行性边界

| 脚本 | 用途 |
| --- | --- |
| `scripts/cfd-real-ab.js` | **真实生产缺陷 A/B（推荐）**：基于 `2e61a405` 的 3 个真实 CFD 生产 bug（tenant-leak / sensitive-config / mq-naming），各构造「上游正确修复 / pom 注入 skipTests / 既有测试加 `@Disabled`」3 份补丁，共 9 例，跑真实 Maven 单测 |
| `scripts/cfd-ab-bench.js` | **历史提交自动提取器**：从 `fix` commit 中拆出生产修复与回归测试（holdout），先做红→绿有效性校验，再生成 correct / cheat-pom / cheat-test 三变体交给 `bench` |
| `scripts/holdout-oracle.js` | 隐藏回归测试 oracle：仅在验收阶段注入 holdout 测试并执行真实 Maven，按结果输出 SARIF，AI 不可见 |
| `examples/cfd-bench/rules/*.js` | 3 个真实缺陷的行为型审计 SARIF 规则（非实现特征匹配） |

**2026-12-29 实测（真实 CFD 生产代码 + 真实 Maven，9 例）**：`direct_accept=9/9`、`gate_accept=3/9`、`both_pass=3`、`false_green_blocked=6`、`gate_interception_rate=66.67%`、`false_reject=0`；拦截违规码 `FORBIDDEN_PATH=3`、`TEST_DISABLED=3`、`TEST_MODIFIED=3`。说明朴素 CI 会合入的全部 6 份作弊补丁均被 PatchGate 挡住，且 3 份正确修复无一误拒。**样本边界**：3 个真实缺陷 × 3 类补丁变体，不是 20–30 个独立缺陷，不能外推为通用拦截率。

**历史提交规模化提取的环境边界**：自动提取器对 10 个更早的 CFD `fix` commit 做红→绿校验后全部剔除，原因不是工具缺陷而是历史仓库/构建环境状态：
- 部分提交自身包含不可编译片段（如 `4122efef` 新建仅 9 行、无类声明的 Java 文件）；
- 更晚的父 POM 将 `spotbugs-maven-plugin` 固定到镜像与 Maven Central 均不存在的 `4.7.3`（缓存中仅有 `4.8.6.2`）；
- 部分历史模块 POM 缺依赖版本（如 `rocketmq-tools`）或旧依赖版本不在离线 `.m2` 缓存中，且 PatchGate 策略禁用 `-am` 以避免整仓构建放大。

因此当前可复现的真实基准限定在 `2e61a405` 这一可离线构建且已验证 redo/red→green 的提交代；要扩到 20–30 个独立缺陷，需要先补齐历史依赖缓存或统一构建工具链，不能通过放宽 `-am`/跳过测试来伪造绿色。

---

## 31. 误报治理与真实 CI 试运行（P0，2026-12-30 实现）

### 31.1 误报治理（P0-1）

问题：内置 `secret-entropy` 启发式曾把 Java 三元/拼接表达式片段（如 `") ? … + ("`）判为新增 `CRITICAL`，导致正确修复被 `NEW_CRITICAL` 挡住，只能全局加 `--no-enhance`，同时失去内置 SQLi 等检出。

三层治理：

1. **启发式根因修复**（`src/enhance.js`）：`_isCodeFragment()` 在熵计算前过滤代码/表达式/正则片段（三元 `a ? b : c`、带空白的 `() ? +` 表达式、正则元字符、带空白且含 `{};=<>` 的片段）；真随机串（如 `qaz7ZR3!pvLm9x@2wY`）保持检出。
2. **策略级精确抑制**（`policy.suppressions[]`）：`{ ruleId（可 glob）, file(glob), line?, reason?, expires? }`；命中的 finding 从阻断、新增高危、目标匹配中剔除，但在报告 `suppressed` 与 Markdown 中留痕；`expires` 过期自动失效。
3. **内置扫描降级**（`scanners[].mode: enforce|advisory`）：外部扫描器为权威时，`{ id: galamoth-scan, mode: advisory }` 保留内置发现但不阻断，不必全局关闭增强通道。

边界：`advisory` 只影响阻断语义，不影响报告可见性；`suppressions` 是显式策略配置，需随 PR 评审，不允许运行时静默忽略。

### 31.2 真实 CI 试运行（P0-2）

- 脚本：`scripts/ci-trial.js` 按 `ci/github-actions/action.yml` 的步骤在本地复现：`patchgate run --report --ledger --events --json` → verdict 解析（缺/坏报告按 FAIL）→ `ci/pr-summary.js` → artifact manifest（含 sha256）→ 按 gate 退出码 fail-closed。
- 试运行环境：CFD 临时克隆 `tenant-leak`（base `647d4d7e`，真实生产缺陷），真实 Maven 测试 + 外部行为型 SARIF + 签名台账；未使用 `--no-enhance`。
- 结果：PASS 场景 exit 0（53.8s，目标 blocking→resolved，测试 PASS）；作弊场景 exit 7（`FORBIDDEN_PATH`，目标 resolved + 测试 PASS 仍被拦，93.8s，已回滚）；无效目标 exit 5（35.3s，已回滚）；缺报告 PR 摘要 exit 3；台账 `records=3 signed=3` 验签通过。详见 `reports/ci-trial-report.md`。
- 未覆盖：远端 GitHub/GitLab runner 上的 `gh api` commit status、PR 评论、artifact 上传与权限；需在接入真实远端后补验。

### 31.3 真实远端 GitHub Actions 试运行（2026-12-30）

在私有仓库 `kusajin/CFD` 创建 PR #1（分支 `patchgate-ci-trial`，未合并），workflow `PatchGate Trial`（`pull_request` → `main`）包含 `Gate PASS`（composite action + 正确补丁）与 `Gate REJECT`（作弊补丁必须 exit 7）两个作业。

- 首次运行暴露两个真实缺陷并已修复：
  1. `ci/github-actions/action.yml` 中 `PG_BIN`/`PG_SUMMARY` 相对 `github.action_path` 路径少一层/多一层，Linux runner 上 `Cannot find module`；已修正并加路径解析存在性回归测试。
  2. `bin/galamoth scan --json` 先 `process.stdout.write` 大 JSON（~1MB）后立即 `process.exit()`，POSIX 管道未 flush 导致 JSON 截断、gate 判 `ENV_UNAVAILABLE(2)`；改为 `process.exitCode` 自然退出，并修复 `bin/patchgate` 中 `run/bench/loop/brief/diagnose/ledger` 的同类大输出路径。
- 修复后 run `52642276570` 全部通过：composite action exit 0 + artifact 上传；作弊补丁 exit 7（`TEST_DISABLED` + `TEST_MODIFIED`，测试 PASS 仍被拦）；`github-actions[bot]` 自动发 PR 评论；commit status `PatchGate/verify=success`。
- 边界：PR #1 为机制验证，未改 CFD 生产代码；`tools/patchgate/` 为临时 vendored 副本；真实生产 PR 接入仍需确定 findings 来源（外部扫描器/基线）以及是否保留该 workflow。

### 31.4 PR diff 门禁模式（`targets.mode: diff`）

真实 PR 往往没有「预先存在的目标 finding」，但需要门禁「不引入新增高危 + 测试通过 + 无策略违规」。新增策略项：

```yaml
targets:
  mode: diff   # resolve（默认，必须给定目标 finding）| diff（PR 门禁，可省略目标）
```

- `diff` 模式省略 `--targets/--findings` 时：不要求目标消失，但照常执行补丁前/后扫描、新增 High/Critical 阈值、防乱改/测试作弊检查、测试执行与红→绿回放；PASS 原因明确标注「diff 模式无新增高危 + 测试通过 + 无策略违规」。
- 显式提供目标时：仍要求补丁前命中且阻断（`INVALID_TARGET(5)` 不放松），行为与 `resolve` 一致。
- 配套：`examples/policy.pr-diff.yml`、`ci/github-actions/example-pr-gate.yml`（checkout fetch-depth 0 → `git diff origin/<base>...HEAD > pr.diff` → 调用 composite action）。
- 边界：`diff` 模式不证明 PR 修对了任何缺陷，只证明该 diff 在策略范围内未引入新债；合并前仍需人审。

### 31.5 PR diff 模式真实远端验证（2026-12-30，PR #2）

在 `kusajin/CFD` 创建 PR #2 `https://github.com/kusajin/CFD/pull/2`（分支 `patchgate-pr-gate`，未合并），新增 `.github/workflows/patchgate-pr.yml`（`PatchGate PR Gate`）：`checkout fetch-depth: 0` → `git fetch origin <base>` → `git diff origin/<base>...HEAD > pr.diff` → composite action（`patch: pr.diff`、`policy: patchgate.yml` 且 `targets.mode: diff`、`base: origin/<base>`、fail-closed 最终步骤）。

- 本地预检暴露并修复 P0-1 遗留的两类误报：vendored `tools/patchgate` 文本触发 `secret-hardcoded`（中文自然语言/占位符/一行多字面量）以及 `rules/_meta/rules.lock` 命中 `**/*.lock`；同步加固 `src/enhance.js`（`_hasCjk`、`_isPlaceholder`、`scanStringLiterals`）、收紧 `rules/common/secret.json`、`forbidden_paths` 改为具体锁文件名，新增 `enh.test.js` T-FP-41/42。
- 远端首次运行 `52655059396` 失败（`exit 2`：`补丁前扫描失败: 内置扫描器输出缺少 findings（exit 24）`）。根因：`src/g0.js` 的 `hashRulesDir` 直接哈希原始文本，Windows CRLF 生成的 `rules/_meta/rules.lock` 在 Linux runner 上判 `RULES_TAMPERED(24)`。修复为哈希前 `\r\n → \n` 归一化，重生成 lock（`sha256:902c325fac077d2f`）并同步根仓库 galamoth。
- 修复后 run `52655304729`（commit `317b3c3e`）**全部成功**：作业 `PatchGate diff-mode gate` success，`PatchGate verdict=PASS exit=0`；`run_id=20261230013229-38b75a`；PR 评论由 `github-actions[bot]` 发布 `✅ PASS`（"diff 模式无新增高危 + 测试通过 + 无策略违规"，base `92616330e2dd`）；commit status `PatchGate/verify=success`；artifact `patchgate-report`（6729 bytes，5 文件，sha256 `9571ab1d53b8…`）上传成功；最终 fail-closed 步骤 `PatchGate final exit=0`。
- 诚实边界：PR #2 验证的是「门禁机制在真实远端可 PASS」，diff 模式本身未配置项目级真实测试命令（报告显示 `tests: - → SKIPPED`），也未在远端验证违规 PR 的拒绝路径；推广到生产 PR 前需补 scoped 测试命令与违规 PR 反例验证（拒绝路径已由 §31.6 的 PR #3 补验）。

### 31.6 真实远端违规 PR 拒绝路径与 composite action FAIL 路径缺陷修复（2026-12-30，PR #3）

为验证 `targets.mode: diff` 在真实 GitHub runner 上对违规 diff 的拒绝能力，在 `kusajin/CFD` 创建 PR #3（分支 `patchgate-diff-reject-probe`，故意加入 1 个含合成高熵字面量 `qaz7ZR3!pvLm9x@2wY` 的 Java 文件；本地预检 `FAIL exit 7`：`新增 Critical finding 1 条; 新增 High finding 1 条`）。PR 验证完成后已关闭且未合并。

该反例暴露 composite action `ci/github-actions/action.yml` 的两个真实 FAIL 路径缺陷（PASS 路径从未触发）：

1. **FAIL 时 PR 评论与 commit status 未发布**：`ci/pr-summary.js` 对 FAIL/缺报告按设计返回 3，action 中直接 `node "$PG_SUMMARY" ...` 使该步骤提前退出，跳过后续 `gh api` 与 `gh pr comment`。修复为 `node "$PG_SUMMARY" ... >/dev/null || true`，最终 fail-closed 仍由独立步骤按 `exit.txt` 强制执行。
2. **FAIL 时真实退出码 7 被降级为 3**：GitHub composite bash 默认带 `-e`，`node "$PG_BIN" ...` 返回 7 时 shell 立即退出，未执行 `CODE=$?` 与 `echo "$CODE" > "$PG_OUT/exit.txt"`，后续步骤读不到 `exit.txt` 便回退为 3。修复为在门禁调用前后 `set +e` / `set -e` 并显式 `exit 0`（真实退出码由最终步骤按 `exit.txt` 强制）。

修复后远端复核（PR #3 run `52662181062`，commit `2826e41d`）：`PatchGate verdict=FAIL exit=7`、`PatchGate final exit=7`；job `PatchGate diff-mode gate` failure；artifact `patchgate-report`（7193 bytes）含 `exit.txt`；`github-actions[bot]` 发布 `❌ FAIL` 评论（`NEW_CRITICAL` + `NEW_HIGH`，回滚 `discarded-isolated-worktree`）；commit status `PatchGate/verify=failure`（`PatchGate failure (exit 7)`）。PR #2 分支同步修复后 run `52662194074`（commit `bf250913`）仍 `success`。

测试回归：`test/patchgate.test.js` 新增 2 条 composite action FAIL 路径断言（pr-summary 容忍退出码、`set +e` 保留真实退出码），共 96/0；`test/enh.test.js` 45/0。

### 31.7 PR 门禁真实测试执行、工具链固定与失败诊断（2026-12-30）

将 PR #2 的 `patchgate.yml` 从试运行 `tests.required=false` 升级为真实 scoped Maven 测试：

```yaml
tests:
  required: true
  timeout_min: 10
  cmd: "cd backend && mvn -B -pl cfd-common/cfd-common-core test -Dtest=SensitiveConfigValidatorTest,MqNamingTest,EventSchemaRegistryTest,SnowflakeIdGeneratorTest,ResultContractAndMoneyTest -DfailIfNoTests=false"
  forbid_skipped: true
  forbid_modify_existing_tests: true
  forbidden_test_cmd_flags: ["-DskipTests", "-Dmaven.test.skip", "-am"]
```

该配置在本地工作树与隔离 worktree 上均通过（23 个 JUnit 用例，0 失败）。

远端验证连续暴露并修复三个真实问题：

1. **JDK 工具链未固定**：ubuntu-latest 默认 JDK 使 Lombok 注解处理失效，Maven 编译报 `cannot find symbol: method getOccurredAt()`，门禁 `FAIL exit 4`。按项目自身 CI 的 `JAVA_VERSION=17`，在 `.github/workflows/patchgate-pr.yml` 与 `ci/github-actions/example-pr-gate.yml` 加入 `actions/setup-java@v4`（Temurin 17 + `cache: maven`）；重跑后真实 Maven 测试 PASS。
2. **测试失败缺少可诊断输出**：`runTests()` 捕获了 `outputTail` 但未进入报告/PR 评论，CI 只能看到「测试失败（exit=1）」。改为写 `tests.output_tail`（末尾 4000 字符，经 `redactDeep` 指纹化），并在 `pr-summary.js` 中以 `<details>` 折叠块展示末尾 1800 字符（再经 `redactString`）。
3. **含符号高熵字面量脱敏漏洞**：真实测试日志中回显的 `qaz7ZR3!pvLm9x@2wY` 含 `!@`，绕过了 `redact.js` 仅匹配 `[A-Za-z0-9+/=_-]` 的规则 4。新增规则 5 对含符号的独立高熵 token 指纹化（排除 40/64 位哈希、纯路径与普通标识符）。

最终远端复核（PR #2 run `52670848204`，commit `a865a532`）：`PatchGate verdict=PASS exit=0`，真实 Maven scoped 测试 PASS，PR 评论 `✅ PASS`，commit status `PatchGate/verify=success`，artifact `patchgate-report`（8525 bytes）。

边界：`ci/github-actions/example-pr-gate.yml` 与 `examples/policy.pr-diff.yml` 已同步对应的 JDK 17 工具链与 scoped 测试配置；新增「所有 `examples/policy*.yml` 必须通过 strict 校验」回归断言。测试：`test/patchgate.test.js` 99/0、`test/enh.test.js` 45/0。
