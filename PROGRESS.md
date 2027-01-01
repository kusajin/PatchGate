# PatchGate 进度总览（PROGRESS）

- 更新：2026-12-31
- 用途：单一入口的「现在到哪了 / 下一步做什么」。详细设计见 `docs/PRD-PatchGate-AI改码独立验收门.md`，实测记录见 `reports/ci-trial-report.md`，使用说明见 `README.md`。

## 一句话定位

> 不信任 AI 的修改，只信任验证结果。

PatchGate 是模型无关的 **AI 改码独立验收门**：对任意 AI 补丁（diff / commit / PR）做隔离复现 → 补丁前后扫描 → 防假绿与防乱改策略检查 → 真实测试 + 红→绿回放 → 判定 / 回滚 / 报告 / 台账。

## 当前状态：MVP 已完成，真实链路已验证

| 能力 | 状态 | 验证证据 |
| --- | --- | --- |
| 策略即代码（零依赖 YAML + 严格校验 + JSON Schema） | ✅ 完成 | `policy check` / `schema`，所有 `examples/policy*.yml` strict 通过 |
| 隔离 git worktree 执行 + 回滚 | ✅ 完成 | 本地 + 远端均验证，回滚 `discarded-isolated-worktree` |
| 目标级前/后扫描（resolve 模式） | ✅ 完成 | 真实 CFD 生产缺陷 `tenant-leak` 验证 |
| 防假绿（空目标/无效目标/跳过或篡改测试/弱化断言） | ✅ 完成 | 无效目标 exit 5、作弊补丁 exit 7 |
| 红→绿回放 | ✅ 完成 | 真实 Maven 单测验证 |
| 防乱改 Change Integrity（禁改路径/越界/禁用测试/二进制等） | ✅ 完成 | `FORBIDDEN_PATH`、`TEST_DISABLED`、`TEST_MODIFIED` 实测 |
| 报告（JSON/Markdown/脱敏）与 PR 摘要 | ✅ 完成 | 远端 PR 评论实测 |
| JSONL 台账 + 哈希链 + HMAC / Ed25519 签名 + 查询/统计 | ✅ 完成 | `ledger verify --require-signatures` 通过；`ledger keygen` + Ed25519 公私钥验签、混合链迁移通过 |
| 外部扫描器 SARIF 适配 + 官方预设（semgrep/gitleaks/trivy/osv） | ✅ 完成 | 单元 + 真实 SARIF 验证 |
| findings 来源契约（`findings check` / `to-manifest`，ADR-019） | ✅ 完成 | 自动识别 SARIF/Semgrep/Gitleaks/Trivy/OSV/manifest；空发现/坏 JSON/越界路径 fail-closed；`Secret`/`Match` 明文丢弃；manifest 往返一致 |
| 外部扫描器 fail-closed | ✅ 完成 | 失败/超时 → `ENV_UNAVAILABLE(2)` |
| `payment-v0` 业务场景包（5 类缺陷 + 反模式） | ✅ 完成 | `pack validate` |
| GitHub / GitLab CI 模板 + composite action | ✅ 完成 | 真实 GitHub Actions 跑通 |
| 提准闭环：`brief` / `diagnose` / `loop` / `ledger stats` | ✅ 完成 | 真实 CFD `MqNaming` 闭环验证 |
| A/B 基准：`bench`（朴素直合 vs 门禁） | ✅ 完成 | 3 缺陷 × 3 变体：直合 9/9、门禁 3/9、拦截 6/9、误拒 0 |
| P0-1 误报治理（代码片段/中文/占位符过滤 + `suppressions` + `advisory`） | ✅ 完成 | `enh.test.js` 45/0，默认配置可用 |
| P0-2 真实 CI 试运行（本地 + 远端 GitHub Actions） | ✅ 完成 | PR #1/#2/#3 实测 |
| `targets.mode: diff`（任意 PR 门禁模式） | ✅ 完成 | 真实远端 PASS + 违规 FAIL 双向验证 |
| 动态选测 `tests.selection`（`mapping` / `auto`） | ✅ 完成 | 13 条回归断言：多命令汇总、未覆盖 fail-closed、禁用标志、红→绿回放、`--repo` 子目录、聚合根 fallback |
| CFD 动态选测配置（auto + `repo: backend`） | ✅ 远端验证通过（含模块级 auto 选测） | 已推送 `kusajin/CFD` 分支 `patchgate-pr-gate`：commit `63351d35`（配置切换）+ `9a258ce2`（`cmd_template` 加 `-am` 与 `-Dsurefire.failIfNoSpecifiedTests=false`，`forbidden_test_cmd_flags` 去掉 `-am`）。PR #2 run `52742020657` PASS exit 0（`fallback` 23 用例）；探针 PR #4（已关闭未合并，分支已删）run `52741443866` PASS exit 0：auto 选出 3 条命令（`fallback` 23 + `MqNamingTest` 7 + `PaymentRouteScorerTest` 8 = 38 用例、skipped 0），台账 `mr_id=4`。本地另验证无匹配 `*Test` → `-Dtest=*` 23 用例 PASS、`checkstyle.xml` → `FORBIDDEN_PATH` exit 7 |
| 台账并发锁 / `expires` 严格校验 / 超时杀进程树 | ✅ 完成 | 6 条回归断言：4 进程并发台账哈希链、超时孙进程心跳停止 |
| 多日 MR 台账观测（`--mr` / `ledger label` / `ledger observe`） | ✅ 工具就绪 | 按日趋势 + 拦截率/误报率口径；流程见 `docs/MR-台账观测流程.md`，真实数据待接入 |
| 多模型交叉验证（`cross` + `policy.models`） | ✅ 工具就绪 | 多 fixer 同门禁 + 独立 verifier 只可否决、fail-closed + 共识置信度；口径见 `docs/多模型交叉验证.md`，真实模型数据待采集 |
| MCP / agent-native 分发入口 | ✅ 工具就绪 | 零依赖 stdio JSON-RPC 2.0（`npm run mcp`），6 个工具供代理改码前取 brief、改码后独立自检、失败取诊断；见 `docs/MCP-接入.md` |
| 变异测试反假测试（`tests.mutation`） | ✅ 工具就绪 | 跨语言轻量变异，仅变异补丁新增非测试行，输出 test effectiveness score，enforce/advisory；见 `docs/变异测试.md` |
| CI-10 安全不变量（`invariants` 默认 enforce） | ✅ 完成 | 删鉴权注解/CORS 通配/CSRF 关闭/空 catch/加密降级/压制注解 → `SECURITY_INVARIANT_WEAKENED` exit 7；advisory 进人审清单（ADR-021） |
| CI-11 反规避（`anti_evasion` 默认 advisory） | ✅ 完成 | 换规则集独立复扫 + 字符串拆分/压制注解启发式 → `EVASION_SUSPECTED`；enforce 可升级 exit 7 |
| CI-05 公共契约变更（`contract_check` 默认 enforce） | ✅ 完成 | 临时 base worktree 与候选提交签名 diff（复用 `apisig.js`）：类删除/继承变化/方法删除与签名变更/字段变更 → `CONTRACT_*` exit 7 |
| CI-12 行为副作用 / CI-14 产物异常 | ✅ 完成（REVIEW 级） | 事务/锁/线程池/超时/缓存键/序列化信号 + symlink（exit 7）/超大文件（人审清单） |
| CI-02/03 细节（default_deny / max_hunks） | ✅ 完成 | `scope.default_deny` 未配 allowed_paths 全量越界；`thresholds.max_hunks` |
| L6 人工评审开关（`human_review`） | ✅ 完成 | `auto|required|on_risk`；命中 → **exit 9 REVIEW**；CI 对 exit 9 放行并标注；`patchgate review approve/reject` 哈希链留痕（挂空审批 fail-closed） |
| CI-08 口径收紧 | ✅ 完成 | 红→绿回放旧代码编译失败不算有效红（人审模式转清单，auto fail-closed `RED_GREEN_COMPILE`） |
| CI-13 覆盖度（JaCoCo） | ⏸ 暂缓 | 依赖 Java 构建产物解析，待真实目标仓数据后再实现（ADR-021） |

**测试基线**：`test/patchgate.test.js` 204/0、`test/enh.test.js` 45/0；`npm test`（全量）通过（run 124/0、sqlrw 16/0、builtin 8/0、dispose-ext 3/0、ratch3 7/0、ci 14/0、regress 24/0）。

## 真实远端验证记录（`kusajin/CFD`）

- **PR #1**（`patchgate-ci-trial`，open 未合并）：机制验证。`Gate PASS` 与 `Gate REJECT` 均成功（作弊补丁 exit 7）；暴露并修复 composite action 路径错误 + POSIX 大 JSON 截断。
- **PR #2**（`patchgate-pr-gate`，open 未合并）：diff 模式 PR 门禁 + 真实 scoped Maven 测试。最终 run `52670848204`（commit `a865a532`）**success**：`verdict=PASS exit=0`、Maven 测试 PASS、PR 评论 `✅ PASS`、commit status `success`、artifact `patchgate-report`（8525 bytes）。过程中修复 `rules.lock` CRLF/LF 跨平台摘要不一致、JDK 17 工具链固定、测试失败诊断输出、脱敏漏洞。
- **PR #3**（`patchgate-diff-reject-probe`，**已关闭未合并**）：故意违规探针。暴露并修复 composite action 两个 FAIL 路径缺陷（FAIL 时评论/status 被跳过、真实 exit 7 被降级为 3）；修复后 `verdict=FAIL exit=7`、`final exit=7`、`❌ FAIL` 评论、status `failure`。

## 已知边界 / 诚实声明

1. **决策：PatchGate 独立新仓库，不合并进 CFD（ADR-017 / ADR-018 / ADR-020）**：已在 `https://github.com/kusajin/PatchGate.git` `main` 完成首次发布（commit `fd6a5de`，含独立 CI workflow、`.gitignore`/`.gitattributes`、清理本机路径）；MIT 许可（`LICENSE` / ADR-018），版本 `0.1.0`（ADR-020，npm 包名 `@kusajin/patchgate`，包结构与安装冒烟通过，tag `v0.1.0` 与 CI publish workflow 已就绪并试跑全绿，实际 publish 待仓库配置 `NPM_TOKEN` 后手动触发 publish workflow）。`kusajin/CFD` 的 PR #1/#2 已按 ADR-020 关闭不合并，仅保留历史验证记录；PR #5（CFD 自身 CI 修复）与门禁无关、独立处置。
2. **diff 模式不证明修对了缺陷**：只证明该 diff 在策略范围内未引入新债；合并前仍需人审。
3. **CFD 动态选测远端已验证 fallback 与模块级 auto 选测，但尚未经真实业务 PR**：`patchgate.yml`（`auto` 选测，`cmd_template` 含 `-am` + `-Dsurefire.failIfNoSpecifiedTests=false`）+ workflow `repo: backend` + 同步后的 vendored `tools/patchgate/` 已推送 `kusajin/CFD` 分支 `patchgate-pr-gate`（commit `63351d35` + `9a258ce2`），PR #2 run `52742020657` PASS exit 0（1 条 `fallback` 命令，23 用例）；探针 PR #4（改 `MqNaming.java` + `PaymentRouteScorer.java`，已验证并关闭未合并、分支已删）run `52741443866` PASS exit 0（3 条命令：`fallback` + `cfd-common/cfd-common-core` + `cfd-services/payment-service`，38 用例）。首次远端 run `52740530805` 暴露：fresh runner 无 `com.cfd:*` 本地快照，`-pl payment-service` 单独跑无法解析同仓兄弟模块，必须 `-am` 从 reactor 构建依赖（且上游模块需 `-Dsurefire.failIfNoSpecifiedTests=false`）。同 commit 的 `CI` workflow 曾失败于 `Checkstyle & PMD` 步骤（存量问题）：根因是 `validate` 阶段 `pmd:check` 在 fresh runner 缺 `com.cfd:*` SNAPSHOT 依赖解析失败，且 `92616330` 将 `UserContextHolder.tenantId()` 改为未绑定即抛异常后，CFD 仓 8 个服务模块及 `cfd-common-web/mybatis` 的存量测试夹具未同步绑定 `UserContext`。已在 CFD 仓单独 PR #5（分支 `fix/ci-tenant-tests`，基于 `main`，commit `0db14280`/`f6838e42`/`cd59cc61`，29 文件）修复：`ci.yml` 改 `test-compile` 生命周期 + SpotBugs 前置 `test-compile` + `setup-node cache-dependency-path`；8 个服务模块新增 `LegacyTenantContextExtension` 绑定旧默认上下文；`CacheGuardAspect` 匿名上下文用占位租户 `none`；`LogicDeleteTest` 注册 `CfdMetaObjectHandler`；`MybatisPlusAutoConfiguration` 补 `OptimisticLockerInnerInterceptor`。本地模拟 fresh maven repo 全量测试 38 模块全绿；远端 CI run `52867075124` **success**（build-and-test + frontend-check 全过）；**PR #5 待合并**，PR #2 同步前其 CI 仍为存量失败。
4. **GitLab CI 模板**仅本地 YAML 解析/模板测试验证，未跑真实 GitLab runner。
5. **A/B 基准样本量小**：3 个真实 CFD 缺陷 × 3 变体；20–30 个独立缺陷的更大基准受历史构建/依赖环境阻塞。
6. **无 GUI**：当前入口为 CLI + MCP stdio（agent 自检）；未做正式 TypeScript 迁移（Node 纯 JS + 可选 JSDoc/`@ts-check`）。
7. **远端 vendored 副本滞后（仅影响历史验证分支）**：`kusajin/CFD` PR #2 分支的 `tools/patchgate/` 停在 `9a258ce2`（2026-12-30），未同步 Ed25519、MCP、变异测试及 174 条断言；按 ADR-017 不会合并进 CFD，该副本仅作为验证快照。

## 后续计划与长期规划

完整的后续计划、阶段路线与长期发展规划见 **`ROADMAP.md`**（本文件只保留要点）：

- **近期（0–4 周，推广到生产 PR 前必须）**：决定 PR #1/#2 去留与 vendoring 策略；补全 scoped 测试覆盖并实测目标仓；确定 findings 来源；采集多日 MR 数据观测；用真实模型 runner 采集多模型交叉验证数据。
- **中期（1–3 个月）**：20–30 个真实缺陷基准；Ed25519 非对称签名；变更影响分析/动态测试选择；变异测试反假测试；可执行业务不变量；MCP/agent 插件分发；GitLab 真实 runner 验证。
- **长期（3 个月+）**：证据链/合规报告；闭环学习与数据飞轮；GUI/IDE；内置扫描器打包；企业版；正式 TypeScript 迁移。

## 文档索引

- `docs/PRD-PatchGate-AI改码独立验收门.md` — 产品 PRD（§31 为真实 CI 试运行全过程）
- `ROADMAP.md` — 后续计划与长期发展规划（阶段路线、优先级、壁垒分层、开放问题）
- `DECISIONS.md` — 关键决策记录（ADR）
- `CHANGELOG.md` — 变更日志
- `docs/QUICKSTART.md` — 接入新项目 Quickstart（5 步）
- `docs/ARCHITECTURE.md` — 架构、阶段流、退出码/检查码速查、已知限制、性能基线
- `reports/ci-trial-report.md` — 本地 + 远端 CI 实测记录（含 run id、commit、artifact 大小）
- `README.md` — 安装、命令、策略、CI 用法与验证记录
- `docs/CFD-审计修复闭环_总汇与操作流程.md` — 原始 CFD/galamoth 背景文档
