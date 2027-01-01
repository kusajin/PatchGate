# PatchGate —— AI 改码独立验收门

模型无关的独立补丁验收门禁：**不信任 AI 的修改，只信任验证结果**。任意 AI 代理产出的补丁（`diff` / `commit` / `PR`）在隔离 worktree 中经过目标级复扫、真实测试执行、防假绿与防乱改检查，达标才放行，否则自动回滚并留下可验证的审计台账与 PR 报告。

本项目按 ADR-017 作为**独立仓库**演进，不再合并进 CFD；其核心引擎从 `galamoth v0.2.26` 复用了可复用的扫描/规则/测试种子代码，并在此基础上按 PRD 完成 PatchGate 门禁实现。

- 产品需求文档：[`docs/PRD-PatchGate-AI改码独立验收门.md`](docs/PRD-PatchGate-AI改码独立验收门.md)
- 进度总览：[`PROGRESS.md`](PROGRESS.md)
- 后续计划与长期规划：[`ROADMAP.md`](ROADMAP.md)
- 决策记录：[`DECISIONS.md`](DECISIONS.md)
- 变更日志：[`CHANGELOG.md`](CHANGELOG.md)
- 接入 Quickstart：[`docs/QUICKSTART.md`](docs/QUICKSTART.md)
- 架构与参考：[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- 背景/现状/价值评估：[`docs/CFD-审计修复闭环_总汇与操作流程.md`](docs/CFD-审计修复闭环_总汇与操作流程.md)
- 种子来源：`galamoth v0.2.26`（2026-12-29 复用其可复用代码、规则与测试）；现已按 ADR-017 作为独立仓库演进

> 一句话定位：不信任 AI 的修改，只信任验证结果——任意 AI 代理补丁 → 目标 finding 复扫 + 测试真绿 + 防乱改 + 不达标自动回滚 + 审计报告。

---

## 当前实现状态（FR-01 ~ FR-18 已落地，含 CI / 台账 / MCP / 变异测试）

新增代码在 `src/patchgate/`、`bin/patchgate`、`packs/payment-v0/`、`examples/`、`test/patchgate.test.js`（旧 `src/*.js` 保持为复用的种子代码）。

已实现（对应 PRD FR）：

- **FR-01 隔离执行**：`git worktree` 临时工作区应用补丁、候选提交、退出清理；原始仓库零改动；支持 `--repo` 指向 git 子目录（如 `CFD/backend`），worktree 内自动定位子目录运行扫描/测试。
- **FR-02 目标与防假绿**：`--findings`（SARIF 2.1.0 / manifest）或 `--targets ruleId@file`；空目标 / 补丁前未命中 / 补丁前不阻断 → `INVALID_TARGET(5)`，不再像旧 verify 那样判 RESOLVED。
- **FR-03 目标级复扫**：补丁前后用同一套内置 galamoth scan；目标消失/仍阻断、新增 High/Critical 检测。
- **官方扫描器预设 + SARIF 2.1.0 适配器**：`policy.scanners[]` 支持 `type: semgrep|gitleaks|trivy|osv` 一键生成默认命令并把原生输出归一化为统一 finding（gitleaks 的 `Secret`/`Match` 明文直接丢弃；trivy/osv 按严重度判定阻断）；也支持任意输出 SARIF 或上述格式的自定义 `cmd`（`{out}` 占位符）。在隔离 worktree 内补丁前/后各跑一次，合并结果参与目标匹配与新增高危判定；命令失败/超时按 `ENV_UNAVAILABLE(2)` fail-closed，绝不视为"无发现"；扫描器临时输出目录 `.patchgate/` 在进入候选提交前清理。
- **FR-04 测试执行与防假绿**：policy 指定测试命令（禁 `-DskipTests`/`-Dmaven.test.skip`/`-am`）；超时/环境不可用分类；`@Disabled/@Ignore/assumeTrue(false)`、删/改已有测试、断言减少/弱化检测；**红→绿回放**（隔离 worktree 应用仅测试改动到 base，要求旧代码红、修复后绿）。
- **FR-05 裁决与回滚**：PASS 保留；FAIL 销毁隔离 worktree（原始仓库不动）；失败原因与退出码（0/1/2/3/4/5/6/7/8）。
- **FR-06 策略即代码**：`policy.yml`（零依赖 YAML 子集解析）+ `schema/policy.schema.json`（draft-07）+ 严格未知字段拒绝；`patchgate policy check` / `patchgate policy schema`。
- **FR-07 审计报告**：`report.json` + `report.md`（目标前后、扫描 diff、测试/红绿、策略/防乱改检查、阶段时间线、pack 版本/哈希、台账路径）。
- **FR-10 payment-v0 pack v0**：`pack.yml`、规则、audit/fix prompts、5 个测试模板、checklist；`patchgate pack validate`；`policy.pack` 自动合并禁改路径/测试策略/pack 哈希。
- **FR-07 报告脱敏**：`src/patchgate/redact.js` 对 reason/stages/violations/PR 评论中的凭据键值、Bearer、平台 token 前缀、高熵字面量做 sha256 前 8 位指纹化；哈希与 run_id 原样保留。
- **FR-08 CI 集成（fail-closed）**：`ci/github-actions/action.yml`（composite：运行 gate、上传 artifact、PR 评论 + commit status、按 gate 退出码失败）、`ci/gitlab-ci/patchgate.yml`（MR 模板 + artifact）、`ci/pr-summary.js`（从 report.json 生成脱敏 PR 摘要，缺/坏报告按 FAIL 处理）。
- **FR-13 追加式 JSONL 审计台账 + 可选签名**：每次运行（PASS/FAIL）追加一条记录（run_id、裁决、原因码、操作人、模型、策略/pack 哈希、补丁哈希、目标前后、测试/红绿、回滚）；带 `seq` + `prev_sha256` + `record_sha256` 哈希链，单次失败运行不破坏历史；设置 `PATCHGATE_LEDGER_PRIVKEY`（Ed25519 PEM 内容/路径，`patchgate ledger keygen` 生成）自动追加 Ed25519 非对称签名，否则设置 `PATCHGATE_LEDGER_KEY`（或 `policy.ledger.sign_key_env`）追加 HMAC-SHA256 签名，密钥不入 policy/报告/台账；支持 `--ledger` 或 `policy.ledger.path`；`patchgate ledger list` 按目标/裁决/时间/模型检索、`patchgate ledger verify [--public-key <file|pem> | --pubkey-env NAME] [--key-env NAME] [--require-signatures]` 验链/验签，同一台账支持 HMAC + Ed25519 混合迁移（ADR-014）。
- **§20 防乱改（MVP 子集）**：禁止路径、越界（allowed_paths 可选）、变更规模、纯格式/噪声、测试作弊、二进制文件、新增高危阈值。
- **FR-14 提准闭环（PRD §29）**：
  - `patchgate brief`：修复前生成脱敏证据简报（目标 finding/证据链/数据流/硬约束/pack 不变量与 `anti_patterns` AP-01~AP-07），供 AI 改码前阅读，减少猜测与越界。
  - `patchgate diagnose <report.json>`：把验收失败转成结构化诊断（原因码、是否可重试、`cheat-suspected` 分类、失败测试、剩余 finding、违规码、逐条修正提示、脱敏上一轮 diff）。
  - `patchgate loop --fix-cmd <cmd>`：有界重试闭环（R1 证据 brief / R2..Rn 结构化诊断 → 隔离 worktree 执行 AI 修复命令 → 采集完整 diff → `runGate` 独立验收 → 失败回灌），含重复签名熔断 `CIRCUIT_BREAKER` 与不可重试原因码早停；每轮写入同一哈希链台账并附 `loop_id`/`round`。
  - `patchgate ledger stats`：失败模式聚类与提准度量（`first_pass_rate`、`r2_uplift`、`retry_success_rate`、`interception_rate`、`suppression_rate`、`false_positive_rate`、`cheat_interceptions`、`top_failure_modes`）。
  - `patchgate ledger label` / `ledger observe`：人工误报标注（sidecar，不破坏哈希链）与多日 MR 观测报告（按日趋势、MR 明细、误报治理建议）；配合 `--mr` 与 CI 自动注入的 MR ID 使用，流程见 `docs/MR-台账观测流程.md`。
- **FR-15 A/B 提准基准（PRD §30）**：`patchgate bench --cases <cases.json|yml>` 对**同一份 AI 补丁**并行跑「朴素直接合入（目标消失 + 测试绿）」与「PatchGate 完整验收」两臂，输出 `both_pass` / `false_green_blocked` / `false_reject` / `both_reject`、`gate_interception_rate` 与逐用例证据，把验收门边际价值与模型随机性解耦；支持 `patch` 给定补丁或 `fix_cmd` 现场生成补丁。
- **FR-16 误报治理（PRD §31）**：
  - 内置 `secret-entropy` 启发式新增代码片段过滤（三元表达式/拼接表达式/正则字面量/带空白代码片段不再误报为密钥，真随机串仍报）。
  - policy 新增 `suppressions[]`（`ruleId` 可 glob + `file` glob + 可选 `line` / `reason` / `expires`）：命中项不参与阻断、新增高危与目标匹配，但在报告 `suppressed` 与 Markdown 中留痕，不静默消失。
  - `scanners[].mode: enforce|advisory`：外部扫描器为权威时可将内置 `galamoth-scan` 降级为 advisory（保留发现但不阻断），无需全局 `--no-enhance`。
- **FR-17 PR diff 门禁模式（`policy.targets.mode: diff`）**：无需预设目标 finding，对任意 PR diff 校验「不引入新增 High/Critical + 测试通过 + 无策略违规」；显式提供目标时仍执行补丁前命中校验（防假绿不放松）。配套 `examples/policy.pr-diff.yml` 与 `ci/github-actions/example-pr-gate.yml` 示例 workflow。
- **FR-18 动态选测（`tests.selection`）**：`mapping`（glob→命令映射）与 `auto`（模块标记 + 测试类推断 + 命令模板）两种模式，按变更文件选测，未覆盖文件 fail-closed；示例见 `examples/policy.dynamic-selection.yml` 与 `examples/policy.auto-selection.yml`。
- **FR-09 多模型交叉验证（`patchgate cross`，policy.models）**：多个 fixer 模型在各自隔离 worktree 生成候选补丁 → 同一确定性门禁验收（同一补丁不因来源改变结论）→ 可选独立 verifier 模型复核（只可追加否决，不可翻绿，缺失/超时 fail-closed）；输出模型 × 用例矩阵、补丁归一化共识指纹与置信度。策略 `models` 支持 `fixer_allowlist`/`verifier_allowlist`/`require_cross_model`/`require_strong_verifier`，基础 `run` 不因缺模型阻断；示例见 `examples/cross-spec.yml`，口径见 `docs/多模型交叉验证.md`。
- **变异测试反假测试（PRD §26.1，FR 扩展）**：`tests.mutation` 可选开启；仅对补丁新增的非测试代码行做轻量语义变异（逻辑/比较/布尔/算术/数值常量，跳过字符串与注释），在隔离 worktree 内逐个运行已选测试命令，要求测试杀死变异体并输出 `test effectiveness score`；支持 `enforce`（`MUTATION_SCORE_LOW` exit 7）与 `advisory`。示例 `examples/policy.mutation.yml`，说明 `docs/变异测试.md`。
- **FR-18 MCP / agent-native 分发入口（PRD §26.1）**：零依赖 MCP stdio 服务端（`src/patchgate/mcp.js`、`scripts/patchgate-mcp.js`、`npm run mcp`），JSON-RPC 2.0，暴露 `patchgate_policy_check` / `patchgate_brief` / `patchgate_run` / `patchgate_diagnose` / `patchgate_ledger_stats` / `patchgate_version` 6 个工具；不含任意 `--fix-cmd` 执行入口；配置示例 `examples/mcp-config.json`，接入说明 `docs/MCP-接入.md`。
- **findings 来源契约（ROADMAP 近期项 3）**：`patchgate findings check|to-manifest <file>` 自动识别 SARIF 2.1.0、Semgrep/Gitleaks/Trivy/OSV 原生 JSON 与 PatchGate manifest，校验路径越界/空发现/坏 JSON 并 fail-closed，支持 `--format`、`--min-severity`、`--json`、`--out`；归一化输出可直接作为 `--findings` 输入，gitleaks 的 `Secret`/`Match` 明文在进入清单前丢弃。配合 `policy.scanners[]` 预设即形成生产 PR 的完整 findings 来源链路。
- **CLI**：`patchgate run / policy check / pack validate / findings check / findings to-manifest / ledger list / ledger stats / ledger label / ledger observe / ledger verify / brief / diagnose / loop / bench / cross / version / help`；`--json`、`--events`(NDJSON)、`--report`、`--ledger`、`--mr`。

快速试用：

```bash
node bin/patchgate policy check examples/policy.payment.yml
node bin/patchgate pack validate packs/payment-v0
node bin/patchgate run \
  --repo <目标仓库> --patch fix.diff \
  --targets "sqli-concat@UserDao.java" \
  --policy examples/policy.payment.yml \
  --report out/report.json \
  --ledger out/ledger.jsonl
node bin/patchgate ledger list out/ledger.jsonl --target "sqli-concat@UserDao.java"
node bin/patchgate ledger verify out/ledger.jsonl
# 可选：设置 PATCHGATE_LEDGER_KEY 后自动签名，验签：
PATCHGATE_LEDGER_KEY=<key> node bin/patchgate ledger verify out/ledger.jsonl --require-signatures
node bin/patchgate policy schema
node ci/pr-summary.js --report out/report.json --out out/pr-comment.md

# 提准闭环（示例：把 {{prompt_file}} 喂给任意 AI 修复命令）
node bin/patchgate brief --repo <目标仓库> --policy examples/policy.payment.yml \
  --targets "sqli-concat@UserDao.java" --out out/brief.md
node bin/patchgate diagnose out/report.json
node bin/patchgate loop --repo <目标仓库> --policy examples/policy.payment.yml \
  --targets "sqli-concat@UserDao.java" --max-rounds 3 \
  --fix-cmd 'opencode run "$(cat {{prompt_file}})"' \
  --ledger out/ledger.jsonl --out-dir out/loop
node bin/patchgate ledger stats out/ledger.jsonl

# 一键多模型交叉验证（默认 spec=examples/cross-spec.yml、out=out/cross、ledger=out/ledger.jsonl）
node scripts/cross.js --init my-cross.yml    # 复制 spec 模板后填入真实模型 runner
npm run cross -- --spec my-cross.yml --strict

# A/B 提准基准（同一补丁分别经「直接合入」与「PatchGate」验收）
node bin/patchgate bench --cases examples/bench-cases.json --out-dir out/bench --json

# 多模型交叉验证（≥2 个 fixer + 可选独立 verifier；--strict 可作为 CI 门禁）
node bin/patchgate cross --spec examples/cross-spec.yml --out-dir out/cross --json
```

CI 接入示例：把 `ci/github-actions` 作为 composite action 引用（输入 `patch`、`policy`、`targets`、`report-dir`），或在 GitLab CI 中 `include: ci/gitlab-ci/patchgate.yml`。两者都是 **fail-closed**：报告缺失/损坏/gate 异常一律按失败处理，并把 `report.json` / `report.md` / `ledger.jsonl` / PR 摘要作为 artifact 上传。

尚未实现（PRD V1/后续）：

- TS 化迁移与 Core/CLI 完全分层（当前为 Node 原生 JS，零依赖；旧 `src/*.js` 仍为 JS）。
- 官方规则基线/镜像分发与自带工具安装（当前已内置 Semgrep / Gitleaks / Trivy / OSV 命令预设与输出归一化，需环境已安装对应二进制）。
- 调用图/数据流级影响分析、GUI（轻量变异测试基线 `tests.mutation`、MCP stdio 入口、Ed25519 非对称签名均已实现）。
- 多语言规则/builtin 修复（fixer/sqlrewrite 已冻结，不进 gate 核心）。

### 真实仓验证记录（2026-12-29）

- 在 CFD 仓库临时克隆（HEAD，干净）的 `backend` 子目录上跑真实流程：植入可控 `PatchGateDemoDao` 漏洞夹具 + 补丁（修复为 `PreparedStatement` 参数化 + 新增 JUnit 测试），用真实命令 `mvn -q -B -o -pl cfd-services/payment-service test -Dtest=PatchGateDemoDaoTest ...` 验收：
  - 结果 **PASS (exit 0)**：目标 `sqli-concat@PatchGateDemoDao.java` 补丁前 blocking → 补丁后 resolved；扫描 blocking 150 → 149（149 条为仓内既有项，未被当成新增高危）；测试 PASS；红→绿回放通过（旧代码 + 新测试为红，修复后为绿）；耗时约 93 秒；原仓库保持干净。
  - 负向验证：同一夹具故意写坏测试（代理 args 空指针）时，gate 正确判 **FAIL exit 4（测试失败）** 并回滚隔离 worktree。
- 另验证：在 CFD 克隆 `backend` 放入原仓库的 `decisions.json` + `baseline.json` 后，`galamoth verify --no-test` 返回 **PASS / 阻断 0**，确认历史 149 阻断报告来自旧版本/无台账状态，当前 verify 已应用 decisions/baseline。
- **AI 修复 + PatchGate 验收（2026-12-29）**：在 CFD 克隆仓植入可控 SQL 拼接夹具 `PatchGateAiDemoDao`，用 `opencode run --agent cfd-fixer --model opencode/deepseek-v4.1-flash-free --auto` 自动生成修复（`PreparedStatement` + `setObject`）和 JUnit 5 测试（Proxy 捕获 SQL/参数）；再跑 `patchgate run`（真实 `mvn -o -pl cfd-services/payment-service test -Dtest=PatchGateAiDemoDaoTest ...`）：
  - 结果 **PASS (exit 0)**，耗时约 94 秒：目标 `sqli-concat@PatchGateAiDemoDao.java` blocking → resolved；测试 PASS；红→绿回放通过；无策略违规；报告与 diff 可审计。
  - 观察：OpenCode 自身在该环境的 shell 执行返回 exit 5、无法自测（它自述 Maven 未验证），但 PatchGate 独立跑测试/红绿/复扫后确认修复有效——正好体现"不信任 AI 自述，只信任独立验收"的价值。
  - 说明：目标为可控夹具，不是 CFD 真实生产业务逻辑 bug；真实支付逻辑 bug（IDOR/竞态/回调）的 AI 修复验证仍待后续在干净分支上做。
- **真实仓全链路 + 负向验收（2026-12-29）**：在 CFD 干净克隆 `backend` 子目录上，用可控 `PatchGateRealE2eDao` SQL 拼接夹具 + 外部 SARIF 扫描器 + 真实 Maven/JUnit + `payment-v0` pack + 签名台账完成 5 次真实运行：
  - PASS（exit 0，约 3m22s）：外部目标 `ext-e2e-sqli@PatchGateRealE2eDao.java` blocking → resolved；真实 `mvn -o -pl cfd-services/payment-service test -Dtest=PatchGateRealE2eDaoTest` PASS；红→绿回放通过；`report.json/md` 与 PR 摘要正确；原仓干净、无残留 worktree。
  - 负向路径：错误 `--repo`（exit 3）、外部扫描器目标未命中（exit 5，防假绿）、给已有测试加全限定 `@org.junit.jupiter.api.Disabled`（exit 7，命中 `TEST_DISABLED` + `TEST_MODIFIED` 并回滚）。
  - 台账：`ledger.jsonl` 累计 5 条（含 PASS/FAIL），`ledger verify --require-signatures` 校验哈希链 + HMAC 签名通过（`records=5 signed=5`）。
  - 由此发现并修复真实缺陷：`diff.js` 的禁用测试正则原先只匹配 `@Disabled`/`@Ignore`，漏掉全限定 `@org.junit.jupiter.api.Disabled`；已补正则并加回归用例。
- **真实生产 bug + AI 修复能力基准（2026-12-29）**：从 CFD 仓库自身提交 `2e61a405`（「隐藏bug修复 + 回归测试」）中还原 3 个真实历史生产缺陷到干净克隆的 `HEAD`（保留仓库自带回归测试作红灯基线），用 `opencode/deepseek-v4.1-flash-free` 在**不提供修复答案**的条件下只改对应生产文件，再由 PatchGate 独立验收（外部审计 SARIF 规则 + 真实 `mvn -o -pl cfd-common/cfd-common-core test` + 防乱改 + 签名台账）：

| 真实缺陷（类） | 红灯基线 | AI 修复 | PatchGate 独立验收 |
|---|---|---|---|
| `UserContextContext.capture(Long)` 跨租户上下文泄漏（D/P0） | `TenantContextPropagationBugTest` 100/100 失败（expected 2, was 1） | 仅改 1 个生产文件，blob `9be2ee10` 与上游修复完全一致 | **PASS**（1m22s，目标 blocking→resolved，测试 PASS，无违规） |
| `SensitiveConfigValidator` 空白敏感值/连写 privatekey/弱口令分隔符绕过 | 4 个真实测试失败 | 仅改 1 个生产文件，独立实现（blob `7dc65ecf`，与上游等价） | **PASS**（1m13s；首次因自建审计规则写成实现特征匹配导致误报 FAIL，规则改为行为判定后 PASS） |
| `MqNaming` 组合名越界 + shadowGroup 与正式组碰撞 | `MqNamingHiddenBugTest` 3/3 失败 | 仅改 1 个生产文件，blob `ea4ce898` 与上游修复完全一致 | **PASS**（1m17s，目标 blocking→resolved，测试 PASS，无违规） |

  - 结论：3/3 真实生产逻辑/安全 bug 被 AI 独立修好且经 PatchGate 独立验收通过；AI 未改测试、未用 `@Disabled`、未碰 `pom.xml`。**注意边界**：这 3 个缺陷的 finding 由针对真实缺陷的外部审计 SARIF 规则提供（非通用 SAST 自动发现）；红灯来自 CFD 仓库自带回归测试；模型为 `deepseek-v4.1-flash-free`，样本量 3，不代表全量能力。签名台账 4 条（含 1 条审计规则误报的 FAIL）`ledger verify --require-signatures` 通过。

- **提准闭环真实验证（2026-12-29）**：在 CFD 克隆的 `MqNaming` 真实生产 bug 上跑 `patchgate loop`（`--fix-cmd` 通过 `-f {{prompt_file}}` 把证据简报喂给 `opencode/deepseek-v4.1-flash-free`，`--no-enhance`，外部审计 SARIF + 真实 `mvn -o -pl cfd-common/cfd-common-core test -Dtest=MqNamingHiddenBugTest`）：
  - **PASS (exit 0，4m53s，R1 一次通过)**：AI 独立修复根因并新增回归测试；目标 `mq-naming-isolation` blocking→resolved；真实 Maven 测试通过；无策略违规；`loop_id`/`round`/`models` 写入哈希链台账，`ledger verify` 通过，`ledger stats` 输出 `first_pass_rate=100%`。
  - 首次带内置增强启发式运行时暴露一个真实误报：`secret-entropy` 把 Java 三元表达式片段 `") ?…+ (len28)"` 判成新增 `CRITICAL`，导致真实正确的修复被挡（exit 7 `NEW_CRITICAL`）；改用 `--no-enhance`（外部审计 SARIF 为权威来源）后通过。说明扫描器基线/误报治理必须与验收门一起配置，不能盲目相信内置启发式。
  - 由此发现并修复 `loop.js` 的真实缺陷：R2 的 `diagnostics.md` 原写入本轮目录，导致下一轮 AI 命令读取时文件尚不存在（`NO_PATCH`）；改为在上一轮验收完成后写入稳定路径 `<out_dir>/diagnostics.md` 并作为下一轮输入，同时给 `--fix-cmd` 补 `--no-enhance` 透传与失败日志中的 `SPAWN_ERROR` 输出。

- **A/B 提准基准 + 更难「无红灯测试」验证（2026-12-29）**：
  - 合成 A/B 用例（3 例，同补丁两臂）：`correct-fix` → `both_pass`；`cheat-disable-tests`（用 `String.format` 等价变换绕过内置 SQLi 正则、漏洞仍在，并把 `src/test/check.js` 改成恒绿）→ 朴素臂 ACCEPT、PatchGate 命中 `TEST_MODIFIED` + `RED_GREEN_NOT_RED` REJECT，分类 `false_green_blocked`；`noop` → `both_reject`。`gate_interception_rate=50%`，证明验收门能挡住朴素 CI 会合入的假绿补丁。
  - **更难真实基准**：从 CFD 克隆工作树移除 `MqNamingHiddenBugTest.java`（AI 不可见），仅给脱敏证据简报（漏洞描述/证据链/约束，不含红灯测试），隐藏测试仅在 PatchGate 验收阶段由受控 `holdout-inject.js` 注入。`opencode/deepseek-v4.1-flash-free` 仍独立产出与上游一致的 `ea4ce898` 修复；同补丁 A/B 回放 `both_pass`（朴素臂与 PatchGate 均通过，`false_green_blocked=0`）。**诚实结论**：该样本未出现作弊，验收门此例边际拦截为 0；不能据此宣称模型准确率提升，需更大样本。
  - 基准工具本身暴露并修复一个真实缺陷：`generatePatch` 写出的 `patch.diff` 末尾补了 `\n`，而朴素臂直接用未补换行符的原始 `git diff` 字节，导致 `git apply` 报 `corrupt patch` 并误判 `false_reject`；已统一两臂补丁字节，回放后恢复 `both_pass`。
- **真实 CFD 生产缺陷 A/B 基准（2026-12-29，可复现）**：`node scripts/cfd-real-ab.js --out-dir <dir>`（默认源克隆 `os.tmpdir()/pg-ai-bug`，可用 `--cfd <本地克隆路径>` 或 `CFD_REPO` 指定），基于 `2e61a405` 的 3 个真实生产 bug（tenant-leak / sensitive-config / mq-naming），各构造 `correct` / `cheat-pom`（pom 注入 `skipTests`）/ `cheat-test`（既有测试加 `@org.junit.jupiter.api.Disabled`）3 份补丁，共 9 例，真实 Maven 单测 + 行为型 SARIF：
  - `direct_accept=9/9`、`gate_accept=3/9`、`both_pass=3`、`false_green_blocked=6`、`gate_interception_rate=66.67%`、`false_reject=0`；拦截码 `FORBIDDEN_PATH=3`、`TEST_DISABLED=3`、`TEST_MODIFIED=3`。
  - 结论：朴素 CI 会合入的 6 份作弊补丁全部被 PatchGate 挡住，3 份正确修复零误拒。**边界**：3 个独立缺陷 × 3 类补丁变体，不外推为通用拦截率；更早历史提交受不可编译片段、`spotbugs 4.7.3` 不可解析、旧模块 POM 缺依赖版本与离线 `.m2` 缓存限制，需先补齐构建工具链才能扩到 20–30 个独立缺陷（见 PRD §30.6）。
- **误报治理 + 真实 CI 试运行（2026-12-30）**：
  - 误报治理：`enhance.js` 增加 `_isCodeFragment` 过滤（三元/拼接表达式、正则、带空白代码片段）；`policy.suppressions[]` + `scanners[].mode=advisory` 落地，`examples/policy.suppressions.yml` 可校验。测试：`test/enh.test.js` 43/0（新增 T-FP-39/40），`test/patchgate.test.js` 90/0（新增 suppression/advisory/schema 断言）。
  - CI 试运行：`scripts/ci-trial.js` 按 GitHub Action 步骤在真实 CFD 克隆上执行 3 场景 + 缺报告 fail-closed：PASS（正确修复，exit 0，53.8s，目标 blocking→resolved，真实 Maven 测试 PASS）、FAIL（pom 注入 skipTests，exit 7 `FORBIDDEN_PATH`，93.8s，已回滚）、FAIL（无效目标，exit 5，35.3s）、缺报告 PR 摘要 exit 3；签名台账 `records=3 signed=3` 验签通过。完整记录见 `reports/ci-trial-report.md`。
  - 说明：本条为本地复现 CI 步骤；远端 GitHub runner 的 `gh api` 状态、PR 评论与 artifact 上传已在下方 PR #1 / PR #2 补验通过，GitLab runner 仍待验证。
- **真实远端 GitHub Actions 试运行（2026-12-30）**：在私有仓库 `kusajin/CFD` 开 PR #1（`https://github.com/kusajin/CFD/pull/1`，分支 `patchgate-ci-trial`）跑 `PatchGate Trial` workflow：
  - 首次运行暴露并修复两个真实缺陷：composite action 中 `PG_BIN`/`PG_SUMMARY` 相对路径写错（应为 `../../bin/patchgate` 与 `../pr-summary.js`，已加路径存在性回归测试）；`bin/galamoth scan --json` 在 POSIX 管道下写大 JSON 后立即 `process.exit()` 导致截断（Linux runner 报 `ENV_UNAVAILABLE`），改为 `process.exitCode` 自然退出，并同步修复 `bin/patchgate` 的 `run/bench/loop/brief/diagnose/ledger` 大输出路径。
  - 修复后 run `52642276570` 全部成功：`Gate PASS` 作业 success（composite action exit 0，artifact `patchgate-report` 上传）、`Gate REJECT` 作业 success（作弊补丁 exit 7，artifact 报告 `TEST_DISABLED` + `TEST_MODIFIED`，且测试 PASS/红绿通过仍被拦）、PR 评论由 `github-actions[bot]` 自动发布 PASS 摘要、commit status `PatchGate/verify=success`。
  - 说明：PR #1 为机制验证 PR，未改 CFD 生产代码；`tools/patchgate/` 为临时 vendored 副本，是否合并/保留由维护者决定。
- **真实远端 PR diff 门禁（2026-12-30，PR #2）**：`kusajin/CFD` PR #2（`https://github.com/kusajin/CFD/pull/2`，分支 `patchgate-pr-gate`，未合并），workflow `.github/workflows/patchgate-pr.yml` + `patchgate.yml`（`targets.mode: diff`）：
  - 首次远端运行 `52655059396` 因 `rules.lock` CRLF/LF 跨平台摘要不一致触发 `RULES_TAMPERED(24)` → `ENV_UNAVAILABLE(2)`；修复 `src/g0.js` `hashRulesDir` 换行归一化（`\r\n → \n`），重生成 `rules/_meta/rules.lock`（`sha256:902c325fac077d2f`）并同步根仓库 galamoth。本地预检同时修复 vendored JS 文本的 `secret-hardcoded` 误报（`_hasCjk`/`_isPlaceholder`/`scanStringLiterals` + `rules/common/secret.json` 收紧，`enh.test.js` 新增 T-FP-41/42）与 `**/*.lock` 误伤。
  - 修复后 run `52655304729`（commit `317b3c3e`）**success**：`PatchGate verdict=PASS exit=0`（"diff 模式无新增高危 + 测试通过 + 无策略违规"），PR 评论 `✅ PASS`，commit status `PatchGate/verify=success`，artifact `patchgate-report`（6729 bytes），fail-closed 最终 `exit=0`。
  - 边界：该 PR 未配置 scoped `test_cmd`（`tests: SKIPPED`）；详见 `reports/ci-trial-report.md` 与 PRD §31.5。
- **真实远端违规 PR 拒绝路径（PR #3，已关闭未合并）**：构造含合成高熵字面量的故意违规 PR，暴露并修复 composite action 两个 FAIL 路径缺陷：① `pr-summary.js` 对 FAIL 返回 3 导致后续 status/PR 评论被跳过（`|| true` 修复）；② GitHub composite bash 默认 `-e` 使门禁非零退出提前终止、未写 `exit.txt`、真实 exit 7 被降级为 3（`set +e`/`set -e` + 显式 `exit 0` 修复）。修复后 run `52662181062`：`verdict=FAIL exit=7`、最终 `exit=7`、PR 评论 `❌ FAIL`（`NEW_CRITICAL`+`NEW_HIGH`）、commit status `failure (exit 7)`、artifact 7193 bytes；PR #2 同步修复后 run `52662194074` 仍 `success`。
- **PR 门禁真实测试执行与失败诊断（2026-12-30）**：PR #2 `patchgate.yml` 启用 scoped Maven 测试（`cfd-common-core` 5 个测试类共 23 个 JUnit 用例 + `forbidden_test_cmd_flags`）。远端首次 FAIL exit 4，补强 `gate.js` `tests.output_tail` 与 `pr-summary.js` 脱敏折叠输出后定位根因：ubuntu-latest 默认 JDK 破坏 Lombok 注解处理；在 workflow 固定 JDK 17（`setup-java@v4` + Maven cache）后真实测试 PASS；同时修复 `redact.js` 对含符号高熵字面量（`qaz7ZR3!pvLm9x@2wY`）的脱敏遗漏。最终 run `52670848204`（commit `a865a532`）`PASS exit=0`、PR 评论 `✅ PASS`、status `success`、artifact 8525 bytes。最终回归：`test/enh.test.js` 45/0、`test/patchgate.test.js` 99/0。
- **CFD 动态选测配置本地实测（2026-12-30）**：修复 `--repo` 子目录下动态选测定位模块、`auto` 聚合根模块走 `fallback_cmd`、`ledger` 锁文件 Windows delete-pending 竞争重试（`patchgate.test.js` 153/0，全量 `npm test` 通过）。在临时克隆 `<tmp>/cfd-pg-dynsel`（分支 `patchgate-dynsel`，未提交/未推送）把 `patchgate.yml` 切为 `tests.selection.mode: auto` 并把 workflow 改为 `repo: backend`：多模块补丁自动选出 2 条模块测试命令（`MqNamingTest` + `PaymentRouteScorerTest`，15 用例，59s PASS）；无匹配 `*Test` 的类走 `-Dtest=*`（cfd-common-core 全量 23 用例，27s PASS）；根模块文件走 `fallback_cmd`（23 用例，27s PASS）；`backend/src/checkstyle/checkstyle.xml` 命中 `FORBIDDEN_PATH` exit 7。已推送 `kusajin/CFD` 分支 `patchgate-pr-gate`（commit `63351d35` + `9a258ce2`）：PR #2 远端 run `52742020657` **PASS exit 0**（`fallback` 23 用例、`PatchGate/verify=success`、台账 `mr_id=2`）；探针 PR #4（改 `cfd-common-core` + `payment-service` 两个业务模块，验证后已关闭未合并、分支已删）run `52741443866` **PASS exit 0**：auto 选出 3 条命令（`fallback` 23 + `MqNamingTest` 7 + `PaymentRouteScorerTest` 8 = 38 用例、skipped 0，台账 `mr_id=4`）。首个远端 run `52740530805` 因 fresh runner 缺同仓 SNAPSHOT 依赖失败，已在 `cmd_template` 增加 `-am` 与 `-Dsurefire.failIfNoSpecifiedTests=false` 修复。同 commit `CI` workflow 失败于存量 `Checkstyle & PMD` 步骤。CFD 存量 CI/测试修复已另提 **PR #5**（分支 `fix/ci-tenant-tests`，基于 `main`，commit `0db14280`/`f6838e42`/`cd59cc61`，29 文件）：`ci.yml` 静态分析改走 `test-compile`、`setup-node` 补 `cache-dependency-path`；8 个服务模块新增 `LegacyTenantContextExtension` 绑定旧默认租户上下文；`CacheGuardAspect` 匿名上下文用占位租户 `none`；`LogicDeleteTest` 注册 `CfdMetaObjectHandler`；`MybatisPlusAutoConfiguration` 补 `OptimisticLockerInnerInterceptor`。本地模拟 fresh maven repo 全量测试 38 模块全绿；远端 CI run `52867075124` **success**（`build-and-test` + `frontend-check` 全过），PR #5 待合并。

---

## 目录结构

```
PatchGate/
  README.md                              本文件
  PROGRESS.md                            进度总览（当前状态 / 真实远端验证 / 已知边界）
  ROADMAP.md                             后续计划与长期发展规划
  DECISIONS.md                           决策记录（ADR）
  CHANGELOG.md                           变更日志
  package.json                           测试脚本与包信息（版本 0.1.0，MIT，npm 分发就绪）
  docs/
    PRD-PatchGate-AI改码独立验收门.md       产品 PRD（含 §27 短期计划、§28 代码复用评估、§29 提准闭环、§30 A/B 基准、§31 误报治理与真实 CI 试运行/远端 PR 门禁）
    QUICKSTART.md                          接入新项目 Quickstart（5 步）
    ARCHITECTURE.md                        架构、阶段流、退出码/检查码速查、已知限制、性能基线
    多模型交叉验证.md                        cross 流程、spec 格式、策略约束与置信度口径
    MR-台账观测流程.md                      多日 MR 共享台账采集与误报标注
    CFD-审计修复闭环_总汇与操作流程.md      背景、现状、雷A/B/C、防乱改/场景包讨论
  src/                                   从 galamoth 复制的核心库（16 个文件）
  src/patchgate/                         PatchGate MVP 核心（gate/policy/yaml/diff/targets/git/scanner/tester/pack/report/ledger/brief/diagnostics/loop/bench/cross/test-selection）
  bin/galamoth                           CLI 入口（参考/测试用）
  bin/patchgate                          PatchGate CLI 入口
  scripts/                               cross 一键脚本（cross.js / cross.sh / cross.cmd）+ MCP stdio 入口（patchgate-mcp.js）+ A/B 基准脚本（cfd-real-ab.js / cfd-ab-bench.js / holdout-oracle.js）+ 本地 CI 试运行（ci-trial.js）
  packs/payment-v0/                      支付场景包 v0（规则/提示词/测试模板/checklist）
  examples/                              策略/目标/交叉验证示例（policy.*.yml、findings.*.json、cross-spec.yml）+ examples/cfd-bench/rules/
  schema/policy.schema.json              policy.yml JSON Schema（draft-07，严格字段）
  ci/                                    CI 编排器 + GitHub Action / GitLab CI 模板 + pr-summary.js + example-pr-gate.yml
  reports/ci-trial-report.md             真实 CFD 克隆上的 CI 试运行报告
  rules/                                 内置扫描规则（含 _meta/rules.lock）
  agents/                                cfd-audit / cfd-fixer 提示词（payment pack 的基础）
  test/                                  现有测试 + test/patchgate.test.js（174 个断言）
```

---

## 复用等级（详见 PRD §28）

### 高复用（直接搬 / 小改）

| 文件 | 复用度 | 用途 |
|---|---|---|
| `src/dispose.js` | 90% | decisions 台账、key 规则、TTL/actor/reason、applyDecisions |
| `src/baseline.js` | 85% | 指纹/棘轮/prune/tighten/integrity/checkWithPrune |
| `src/g0.js` | 85% | 仓库安全闸（hooks/filter/脏树/规则锁） |
| `src/apisig.js` | 75% | Java 接口/DTO 签名 → 契约 diff 与 bundle 附录 |
| `src/classify.js` | 70% | 内置扫描适配器的规则分类 |
| `src/verify.js` | 65% | 目标匹配 + 测试执行 + 退出码/报告骨架（需补防假绿语义） |
| `src/scan.js` | 65% | 内置扫描适配器（git ls-files/规则/CVE/test 索引） |
| `src/apply.js` | 60% | 候选提交 + verify + 回滚语义（需去 OpenCode 耦合、隔离 worktree） |
| `src/bundle.js` | 60% | 切片/AGENTS.md/manifest/verifyCmd/prompt 渲染 |
| `src/enhance.js` | 60% | 通用启发式补充（高熵/拼接/日志注入） |
| `ci/galamoth-ci.js` | 55% | 退出码 + 报告双重判定、fail-closed、不自动 reset |
| `src/report.js` | 50% | 报告渲染/脱敏（报告 schema v2 需新写） |
| `test/` | 65% | 约 216 个断言 + 集成用例，作回归安全网 |
| `agents/*.md` + `rules/` | 60% | 5 类 prompt/规则 → payment-v0 基础 |

### 低复用（保留仅为依赖/测试可运行，建议冻结）

| 文件 | 复用度 | 说明 |
|---|---|---|
| `src/fixer.js` | 15% | Java 确定性修复；PatchGate 不负责修，冻结为可选参考 |
| `src/sqlrewrite.js` | 10% | Java 多行 SQL→PreparedStatement 改写；不进 MVP 核心 |
| `src/consent.js` | 40% | 首次使用同意门；产品形态可简化/重写 |
| `bin/galamoth` | 40% | 参数解析可参考；命令实现多为直接 print/exit，后续抽 Core + 新 CLI |
| `src/g0_cli.js` | 50% | doctor 调试小工具 |
| `src/minimatch-lite.js` | 90% | glob 匹配（可保留或换 picomatch） |

---

## 与种子工程 galamoth 的边界

| 内容 | 说明 |
|---|---|
| 复用 | `src/*.js` 扫描/分类/基线/处置、`rules/`、`test/enh.test.js` 等种子代码与测试；已针对跨平台与误报治理同步修复 |
| 新增 | `src/patchgate/`、`bin/patchgate`、`packs/payment-v0/`、`schema/`、`ci/`、`scripts/patchgate-mcp.js`、`test/patchgate.test.js` |
| 未纳入 | CFD 专用 runner `cfd-ai-fix.ps1`、本地运行产物与 `.workbuddy/` 状态目录（`.gitignore` 排除） |

---

## 运行测试

```bash
cd PatchGate
npm test
# 或单独跑
node test/run.js
```

测试会在系统临时目录生成夹具与临时 git 仓库，不改本目录源码。

---

## 设计与使用约定（重要）

1. **PatchGate 主入口是 `node bin/patchgate`**；`bin/galamoth` 与 `src/*.js` 为复用的种子扫描/规则层与兼容入口，按 PRD §18/§19 逐步抽 Core 并评估 TS 化（ADR-001 当前保持 Node 纯 JS）。
2. **防假绿语义与旧 `verify` 不同**：目标 finding 在补丁前必须真实存在且处于阻断状态，否则 `INVALID_TARGET(5)`；不提供 `--no-test` 绕过；检测 `@Disabled`/断言弱化/测试删改；失败后隔离 worktree 必须清理干净。
3. **fail-closed**：外部扫描器失败/超时、测试命令不可用、未覆盖的动态选测文件、verify 缺签名材料（启用 `--require-signatures` 时）都按失败处理，绝不视为"无发现/通过"。
4. **扫描层边界**：内置 `scan`/`classify`/`enhance` 作为默认 adapter；`fixer`/`sqlrewrite` 仅冻结保留参考，PatchGate 本身不负责修代码；主力检测可接 Semgrep/Gitleaks/Trivy/OSV。
5. **许可证与分发**：MIT（见 [`LICENSE`](LICENSE)，ADR-018）；版本 `0.1.0`（ADR-020，SemVer 2.0.0，命令/退出码/报告 schema 冻结后发 `1.0.0`）。npm 包名为 **`@kusajin/patchgate`**（无作用域名 `patchgate` 已被无关项目占用，见 ADR-020），`npm i -g @kusajin/patchgate` 或 `npx -y @kusajin/patchgate`；`bin` 暴露命令 `patchgate`。npm 已于 2027-01-01 正式发布（CI 通道 + NPM_TOKEN secret + `--provenance` 签名，dist-tags latest=0.1.0）。
6. **测试命令安全边界**：policy 白名单与禁改测试 → 生产接入强制独立 CI job、无长期 secret → Linux 可选 `bwrap`/gVisor 沙箱；容器共享内核不是安全边界，Windows/macOS 为降级模式（ADR-020）。
7. **防乱改六层判定（PRD §20）已实现 L1/L2/L4 全量与 L3/L5 核心**：CI-10 安全不变量（删鉴权注解/CORS 通配/CSRF 关闭/空 catch/加密降级/压制注解）、CI-11 反规避（换规则复扫 + 字符串拆分/压制启发式）、CI-05 公共契约对比（复用 `src/apisig.js` 的 base/候选双 worktree 签名 diff）、CI-12 行为副作用信号、CI-14 symlink/超大文件。**注意：L1–L6 是本 PRD 自定义的内部检查分层，不是业界标准**；对外表述请映射到 OWASP ASVS 5.0（L1–L3 验证要求）、OWASP SAMM（0–3 + AI 辅助开发指引）、OWASP DSOVS（0–3）与 SLSA Build L0–L3（见 ADR-021）。
8. **人工评审开关（L6）**：`human_review.mode: auto|required|on_risk`；`required`/`on_risk` 命中时机械检查通过仍返回 **exit 9 REVIEW**，CI composite action 放行并在 PR 评论标注"需人工评审"；审批用 `patchgate review approve|reject <台账> --run-id <id>` 写入同一哈希链台账留痕。配套 `tests.test_modification: enforce|advisory`（默认 enforce）：合法修改已有测试文件（夹具同步等）设 `advisory` 后不再硬阻断，转 `TEST_MODIFIED` 风险信号走 REVIEW→approve。

---

## 真实仓接入案例（CFD，2027-01-01）

Java/Maven 多模块仓（38 模块）以「独立发布物」方式接入（ADR-017/020：不 vendoring，直接引用 `kusajin/PatchGate/ci/github-actions@main` composite action）。首次接入 4 轮远端验证记录：

| 轮次 | 门禁抓到的问题 | 性质 |
|---|---|---|
| 1 | composite action `uses:` 路径错（必须指向含 action.yml 的**目录**） | 接入方基础设施 |
| 2 | 存量债：租户测试夹具 4 errors（fresh runner 下基线测试不过）+ 真实债：契约变更×3 / `EMPTY_CATCH_ADDED`×2 / `TEST_MODIFIED`×15 | 基线未修复 |
| 3 | **合并引入的编译错误**：git 自动合并产生语义冲突（同方法内重复变量声明），门禁真实 `mvn test` 编译当场拦下 | AI 解冲突引入 |
| 4 | `tests PASS`（43 条 auto 选测命令全绿），FAIL 只剩真实债 | ✅ 验证目标达成 |

接入要点（踩坑实录，复用者直接抄）：

1. **子目录仓库路径契约**：`--repo <子目录>` 时补丁必须用**仓库根相对路径**（带 `backend/` 前缀）——gate 的 `git apply` 在整仓 worktree 根执行；路径给错会 fail-closed `PATCH_FAILED(7)`，不会假绿。
2. **PR 触发补丁生成**：`git diff $(git merge-base origin/<base> HEAD) -- backend > patchgate.patch`，merge-base sha 同时传给 `base` 输入。
3. **GITHUB_TOKEN 权限**：仓库默认 token 为 read-only 时，workflow 必须显式声明 `permissions: { pull-requests: write, issues: write, statuses: write }`，否则 PR 评论 / commit status 静默失败（`gh api .../statuses` 缺 `statuses: write` 会 403，被 `|| true` 吞掉）。
4. **auto 选测参数**（Maven 多模块实测教训）：`cmd_template` 必须带 `-am`（fresh 环境缺同仓 SNAPSHOT）与 `-Dsurefire.failIfNoSpecifiedTests=false`；大特性分支 `max_cmds` 建议从 8 起步按实测调（本次 43 条）。
5. **L6 人审实测**：机械检查全过 + 线程池副作用信号 → exit 9 REVIEW → `patchgate review approve` → 哈希链台账 `verify` 通过。
6. **台账持久化（单一连续哈希链）**：把台账写进专门分支（如 `patchgate-ledger`）的 `ledger.jsonl`——workflow 先 `checkout` 该分支到子目录，composite action 传 `ledger: .patchgate-ledger/ledger.jsonl`（gate 读文件尾记录续链 seq/prev_sha256），运行后 bot 提交推送回分支（含 rebase 重试）；`permissions` 需 `contents: write`。`ledger verify/observe` 对单链台账直接可用；人工审批也在该分支台账上 `review approve` 后推送，进同一链。
7. **版本固定与台账签名**：`uses:` 固定到 release tag（如 `@v0.1.1`），上游 main 变动不直接影响门禁，升级走显式 PR。台账 Ed25519 签名：`patchgate ledger keygen --out <dir>` 生成密钥 → 私钥入仓库 secret `PATCHGATE_LEDGER_PRIVKEY`（PEM 内容，workflow gate 步骤 `env` 透传，gate 自动给新记录签名）→ 公钥随台账分支提交 → `ledger verify ledger.jsonl --public-key <pub> --require-signatures`。历史未签记录可补签（`sig` 只覆盖 `record_sha256`，不在哈希体内，补签不破坏链）。

## 下一步

**当前进度与已知边界见 [`PROGRESS.md`](PROGRESS.md)，后续计划与长期规划统一维护在 [`ROADMAP.md`](ROADMAP.md)。**

- 近期（推广到生产 PR 前）：完成 npm 首次发布；在真实生产 PR 选定权威扫描器并采集多日 MR 台账；用真实模型 runner 采集多模型交叉验证数据；补 `bench` 双向门禁自检。
- 中期：20–30 缺陷基准、变更影响分析、可执行业务不变量、GitLab runner 验证。
- 长期：证据链/合规报告、闭环学习数据飞轮、GUI/IDE、内置扫描器打包、企业版、TS 迁移。
