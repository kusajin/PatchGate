# PatchGate 变更日志（CHANGELOG）

- 格式：按日期倒序，每条写「做了什么 / 为什么 / 验证」。
- 版本号：`0.1.0`（ADR-020，脱离种子工程 `galamoth v0.2.26` 的继承版本号）；未发布正式稳定版，命令/flag/退出码/报告 schema 冻结后再发 `1.0.0`。

---

## 2027-01-01

### 0.1.2：修复 secret-entropy 对英文报错文案的误报（A3）
- 背景：CFD 真实仓中 `secret-entropy` 启发式把英文报错前缀（如 `"Invalid cfd.binlog configuration: "`、`"invalid schemaVersion: "`）判为 CRITICAL 高熵密钥，需靠 2 条带过期日的 `suppressions` 兜底。
- 根因：`src/enhance.js:_isNaturalLang` 要求 ≥3 个词段、且单词最长 12 字符，导致 2 词短报错与含 13 字符词 `configuration` 的文案漏过过滤。
- 修复：放宽为 ≥2 个纯字母词段（允许长词/camelCase）、字典字母占比 ≥0.8、必须含空白；真随机串（无空白，如 `qaz7ZR3!pvLm9x@2wY`）仍检出。实测 CFD backend：目标文件误报 8+→0，总 findings 95→55、阻断 82→20。
- 测试：`test/enh.test.js` 新增 T-FP-43（含真随机串保底断言）→ **46/0**，CFD 可移除 2 条临时 suppressions（原 expires 2027-04-01）。

### 0.1.1：`tests.test_modification: enforce|advisory`（修改已有测试文件的人审通道）
- 背景：CFD 真实合并 PR（#8）暴露产品缺口——`TEST_MODIFIED` 在 `diff.js` 硬编码无条件违规、无策略开关，合法重构（夹具同步等 15 个测试文件）无法通过门禁。
- 新增 `tests.test_modification: enforce|advisory`（默认 `enforce` 保持原语义）：`advisory` 时不产生 TEST_MODIFIED 违规，转为 `TEST_MODIFIED` 风险信号进人审清单；配合 `human_review: on_risk` → exit 9 REVIEW → `review approve` 留痕放行。与 `contract_check` 的 enforce/advisory 模式对称。
- `DEFAULT_RISK_CHECKS` / 默认 `human_review.risk_checks` 加入 `TEST_MODIFIED`；schema/QUICKSTART/README 同步。
- 测试：`patchgate.test.js` +5 条断言 → **209/0**。

### 补齐防乱改六层判定缺口 + L6 人工评审开关（ADR-021）
- **CI-10 安全不变量**（`diff.js:scanSecurityInvariants`，`invariants` 默认 enforce）：删除鉴权注解（`@PreAuthorize/@Secured/@RolesAllowed` 等）、`@CrossOrigin("*")`、`csrf().disable()`、新增空 catch、MD5/SHA-1/DES/ECB 降级、`@SuppressWarnings` 压制安全告警 → `SECURITY_INVARIANT_WEAKENED` exit 7；advisory 只记录并进人审风险清单。
- **CI-11 反规避**（`gate.js` 新增 `anti_evasion` 阶段，默认 advisory）：换规则集（noEnhance）独立复扫 + 字符串拆分/压制注解启发式 → `EVASION_SUSPECTED`；enforce 可升级 exit 7。
- **CI-05 公共契约**（新增 `src/patchgate/contract.js`，复用 `src/apisig.js`）：临时 base worktree 与候选提交各采一次 public 签名，diff 出类删除/继承变化/方法删除与签名变更/字段删除与类型变更 → `CONTRACT_*` exit 7；新增重载不算违规；仅补丁含 .java 时执行。
- **CI-12 行为副作用**（REVIEW 级）：`@Transactional`/`synchronized` 删除/线程池/超时/缓存注解/`serialVersionUID` 变更进 `behavior_side_effects`，由人审开关消费。
- **CI-14 / L1 细节**：`artifact.forbid_symlink`（默认 true）+ `max_file_bytes`；`scope.default_deny`；`thresholds.max_hunks`（TOO_MANY_HUNKS）。
- **L6 人工评审开关**：`human_review.mode: auto|required|on_risk`（默认 auto）+ `risk_checks`；`required`/`on_risk` 命中时机械检查通过仍返回 **exit 9 REVIEW**；CI composite action 对 exit 9 放行并在 PR 评论标注"需人工评审"；新增 `patchgate review approve|reject <台账> (--seq|--run-id)`，人审记录 `type:"human_review"` 进同一哈希链（挂空审批 fail-closed 拒绝，`ledger stats` 口径只统计 run 记录）。
- **CI-08 口径收紧**：红→绿回放旧代码编译失败不算有效红（人审模式转风险清单，auto 模式 fail-closed `RED_GREEN_COMPILE`）。
- **标准声明**：PRD §20 新增 §20.0——L1–L6 为内部检查分层而非业界标准，给出 ASVS 5.0 / SAMM（含 AI 辅助开发指引）/ DSOVS / SLSA / CMMI 映射表；CI-13（JaCoCo 覆盖度）暂缓。
- 文档同步：README 使用约定、QUICKSTART（退出码 9 + human_review 配置 + 新检查）、ARCHITECTURE（阶段流/退出码）、DECISIONS ADR-021；`schema/policy.schema.json` 新增 scope/invariants/anti_evasion/contract_check/artifact/human_review 与 max_hunks/max_file_bytes。
- 测试：`test/patchgate.test.js` 新增 23 条断言 → **204/0**；修复 contract_check 在已提交 worktree 内自比较导致永远检不出变更的真 bug（改用临时 base worktree 对比）。

### npm 正式发布 + CFD 真实仓首次接入
- **`@kusajin/patchgate@0.1.0` 发布到 npm**（CI 通道：`NPM_TOKEN` secret + tag 触发 + `--provenance` 签名；首次 403 为 token 未勾 bypass-2FA，npm 要求发布必须 2FA/bypass-2FA token，重新生成后成功）。安装：`npm i -g @kusajin/patchgate`。
- 修复 `test/ratch3.test.js` 日期轮转 flake（到期锚点写死 2027-01-01/2027-03-28，跨日后「未过期」前提失效；改为 now+2d/now+30d 动态取值；种子仓同款测试同步修复）。
- **CFD 真实仓接入验证（PR #6，4 轮远端）**：composite action 引用路径 → 存量租户夹具债（对方 PR #5 已合并）→ **门禁抓出 git 自动合并引入的编译错误**（真实 mvn test 当场拦截）→ `tests PASS`（43 条 auto 选测命令）只剩真实债。全链路（merge-base 补丁 → composite action → 扫描/契约/反规避 → auto 选测 → PR 评论/commit status/artifact/台账）跑通，本地与远端结果逐项一致。
- 接入要点沉淀进 README「真实仓接入案例」：子目录仓库补丁必须仓库根相对路径；`uses:` 指向含 action.yml 的目录；GITHUB_TOKEN read-only 仓库需显式 `permissions: pull-requests: write`；Maven 多模块 `cmd_template` 必带 `-am` + `-Dsurefire.failIfNoSpecifiedTests=false`；`max_cmds` 大分支实测调优（8→12）。
- L6 人审通道端到端演练：exit 9 REVIEW → `review approve` → 哈希链 `ledger verify` 2 记录全签名通过。

## 2026-12-31

### 业界成熟方案对照与最小决策包（ADR-020）
- 逐项对照 SemVer 2.0.0、npm `bin`/npx、Prowler/Semgrep/Gitleaks/TruffleHog、OASIS SARIF 2.1.0、SWE-bench Pro V2 双向门禁、NIST 独立可信测试建议、bubblewrap/gVisor/microVM 隔离分层、GitHub Windows matrix、DORA、SOC 2 / ISO 27001 / SLSA+in-toto，形成可执行的最小决策包。
- `package.json` 版本改为 **`0.1.0`**，移除 `private: true` 与 `galamoth` bin 别名，增加 `files` 白名单与 `publishConfig.access: public`，归一化 11 个 CRLF 工作树文件为 LF（避免 POSIX 下 shebang 带 `\r` 导致 bin 失效）；`npm pack` + 临时目录安装冒烟通过（107 文件、298.3 kB）。
- npm 无作用域名 `patchgate` 已被无关项目占用（`patchgate@0.3.3`，`shivae372-hub/patchgate`），故定名 **`@kusajin/patchgate`**（registry 404 确认可用），命令名仍为 `patchgate`；新增 `.github/workflows/publish.yml`（tag `v*` 触发，版本一致性校验 + `npm test` + `npm publish --provenance`）。实际首次 publish 待 `npm login` 或 CI `NPM_TOKEN`。
- 测试命令安全边界按三层落地规划：policy 白名单与禁改测试（已实现）→ 生产接入独立 CI job 且无长期 secret → Linux 可选 `bwrap`/gVisor；文档声明 Windows/macOS 为降级模式。
- CFD 历史验证 PR #1/#2 按 ADR-017/ADR-020 关闭不合并（`state_reason=not_planned`，保留审计评论与分支），PR #5 独立处置；文档同步 `DECISIONS.md`、`ROADMAP.md`、`PROGRESS.md`、`README.md`、PRD §16。
- 种子测试 `test/run.js:T-FIX-1` 断言从 `bin.galamoth` 改为 `bin.patchgate`；本地全量 `npm test` 通过（`run` 124/0、`patchgate` 181/0），远端 Ubuntu CI run `52974687932` **success**（commit `a8e115e`）。
- CI 发布通道就绪（commit `05c89d6`、tag `v0.1.0`）：`.github/workflows/publish.yml` 增加 npm 11.5.1+（支持 `--provenance`）与 `NPM_TOKEN` 缺失时的显式跳过保护；手动触发 run `52980120240` **success**（校验版本一致性、`npm test`、`npm pack --dry-run` 全过，因 secret 未配置而跳过 publish）。注：首次推送 tag 时 GitHub 未自动触发该新增 workflow，配置 secret 后需在 Actions → publish → Run workflow 手动执行一次以完成首次发布。

### findings 来源契约（ROADMAP 近期项 3，ADR-019）
- 新增 `src/patchgate/findings.js` 与 CLI `patchgate findings check|to-manifest <file>`：自动识别 SARIF 2.1.0、Semgrep / Gitleaks / Trivy / OSV 原生 JSON 与 PatchGate manifest，输出目标数/阻断数/规则清单/严重度分布；支持 `--format`、`--min-severity`、`--json`、`--out`。
- fail-closed：坏 JSON、缺文件、未知格式、空发现、绝对路径或 `..` 越界路径均 exit 3；`minSeverity` 过滤后无目标给出显式警告；Gitleaks `Secret`/`Match` 明文在归一化入口即丢弃。
- `to-manifest` 产出的规范清单可直接作为 `--findings` 输入；`src/patchgate/targets.js:dedupe` 省略空 `line` 字段，保证 SARIF ↔ manifest 往返目标一致。
- 文档：`docs/QUICKSTART.md` 新增 findings 来源契约步骤，README、PROGRESS、ROADMAP 近期项 3、ADR-019 同步；`test/patchgate.test.js` 新增 7 条断言 → 181/0。

### 许可证确定：MIT（ADR-018）
- 用户决策采用 MIT：新增 `LICENSE`（`Copyright (c) 2026 kusajin`），`package.json` 设 `"license": "MIT"`；`private: true` 保留以防误发 npm 包。
- 文档同步：README 使用约定、PROGRESS 已知边界、ROADMAP 近期项 1 与开放问题 1、DECISIONS ADR-018。

### 独立仓库首次发布（`kusajin/PatchGate`）
- 按 ADR-017 将本地 PatchGate 工作目录初始化为独立 git 仓库并推送 `main`（首 commit `fd6a5de`），目标仓库 `https://github.com/kusajin/PatchGate.git`。
- 新增独立仓库卫生文件：`.gitignore`（排除 `.backup/`、`.workbuddy/`、`.galamoth/`、运行产物）、`.gitattributes`（统一 LF 避免跨平台 CRLF 破坏 shell 入口与 `rules.lock`）、`.github/workflows/ci.yml`（Node 20 跑 `policy check` / `pack validate` / `npm test`）。
- 发布前清理：README/文档/agents/报告中的本机绝对路径改为占位符；`scripts/cfd-real-ab.js` 与 `scripts/cfd-ab-bench.js` 默认路径改为 `CFD_REPO` 或临时目录/当前目录；`README.md` 顶部与末尾段从"复制种子工程"重写为独立仓库定位；`package.json` 增加 repository/homepage、更新描述。
- 发布前校验：全量 `npm test` 通过（`test/patchgate.test.js` 174/0），绝对路径与密钥扫描零命中；许可证当时仍未决定（同日稍后已定为 MIT，见上节），版本号暂沿用 `0.2.26`。
- 独立 CI（Ubuntu / Node 20）首跑暴露 3 处跨平台与环境隔离缺陷，已逐一修复并最终全绿（run `52907588618` success；`run.js` 124 + `enh` 45 + `builtin` 8 + `sqlrw` 16 + `dispose-ext` 3 + `ci` 14 + `regress` 24 + `patchgate` 174 = 408 断言 0 失败）：
  1. `26159d1` `test/run.js` C1：外层 `CI=true` 导致 `apply` 选 `none` 回滚，测试中临时清 `CI` 并恢复；
  2. `7be94d6` `test/regress.test.js`：consent 测试同时隔离 POSIX `HOME` 与 Windows `USERPROFILE`，避免 runner 全局同意记录污染；
  3. `73f48ba` `src/patchgate/tester.js`：Linux 下按 `/proc` PPID 链补杀 `setsid` 脱离进程组的孙进程，修复测试超时后的孤儿进程残留。

### 仓库形态决策（ADR-017）
- 用户决策：**PatchGate 独立成新仓库，不合并进 CFD**；CFD 上 PR #1/#2 仅作历史验证快照，PR #5 为 CFD 自身 CI 修复、与门禁无关。
- 文档同步：ADR-017、PRD §16 开放问题 5、ROADMAP 近期项 1 与开放问题 5、PROGRESS 已知边界 1/7。

### 变异测试反假测试（ROADMAP 中期项 9，ADR-016）
- `src/patchgate/mutation.js`：仅对补丁新增的非测试代码行做 6 类字符串外语义变异，逐个在隔离 worktree 中运行已选测试命令，输出 `test effectiveness score`（killed/survived/errors）。
- `policy.js` + `schema/policy.schema.json`：`tests.mutation`（enabled / max_mutants / min_score / timeout_min / mode）严格校验，默认关闭。
- `gate.js`：新增 `mutation` 阶段事件；`enforce` 模式得分低于阈值 → FAIL exit 7 `MUTATION_SCORE_LOW`；全部变异体环境不可用 → `ENV_UNAVAILABLE(2)` fail-closed；`advisory` 仅报告。
- `report.js` + `ci/pr-summary.js`：报告与 PR 评论展示 score/阈值/存活变异体。
- `test/patchgate.test.js` 新增 8 条断言（纯函数/解析/生成/执行/weak enforce/advisory/strong enforce/策略校验）→ 174/0。
- 新增 `examples/policy.mutation.yml`、`docs/变异测试.md`；文档同步 ROADMAP、PROGRESS、README、ARCHITECTURE、ADR-016。

### MCP / agent-native 分发入口（ROADMAP 中期项 11，ADR-015）
- `src/patchgate/mcp.js` + `scripts/patchgate-mcp.js`：零依赖 MCP stdio 服务端（JSON-RPC 2.0，`2024-11-05`），6 个工具 `patchgate_policy_check` / `patchgate_brief` / `patchgate_run` / `patchgate_diagnose` / `patchgate_ledger_stats` / `patchgate_version`；不含任意 `--fix-cmd` 执行入口，stdout 严格 JSON-RPC、日志走 stderr。
- `package.json` 新增 `npm run mcp`；新增 `examples/mcp-config.json` 与 `docs/MCP-接入.md`（含代理工作流、安全边界、连通性自检）。
- `test/patchgate.test.js` 新增 8 条断言（协议握手/通知/错误码、tools/list 安全约束、6 工具调用、stdio 端到端与 parse error、入口文件）→ 166/0。
- 文档：ADR-015、ROADMAP 中期项 11、PROGRESS、README FR-18、`docs/ARCHITECTURE.md`。

### Ed25519 非对称台账签名（ROADMAP 中期项 7，ADR-014）
- `src/patchgate/ledger.js`：新增 `generateKeypair()` / `keyFingerprint()` / `signEd25519()` / `verifyEd25519()` / `resolveKeyMaterial()`；`appendLedger()` 支持 `privateKey`（PEM 内容或路径）写 `sig_alg: ed25519`，`verifyLedger()` 支持 `publicKey` 验签；保留 HMAC-SHA256 并允许同一台账混合两种算法（迁移期）；缺对应验签材料按 fail-closed 报错。
- `src/patchgate/gate.js`：`PATCHGATE_LEDGER_PRIVKEY` 优先于 `PATCHGATE_LEDGER_KEY`，私钥不入 policy/报告/台账。
- `bin/patchgate`：新增 `ledger keygen [--out <dir>] [--json]`（私钥 0600 / 公钥 0644 + sha256 指纹）；`ledger verify` 新增 `--public-key` / `--pubkey-env`（默认 `PATCHGATE_LEDGER_PUBKEY`）。
- 测试：`test/patchgate.test.js` 新增 5 条断言（keygen、Ed25519 签名且私钥不落盘、正确/错公钥、CLI 两路径、HMAC+Ed25519 混合链），共 158/0；保留既有 HMAC 回归（无密钥只验哈希链行为兼容）。
- 文档：ADR-014、ROADMAP 中期项 7、PROGRESS、README FR-13、QUICKSTART、ARCHITECTURE。

---

## 2026-12-30

### 测试跨平台修复（检修）
- 新增 `test/shell.js`：定位 POSIX shell（Windows 自动探测 Git for Windows 的 `bin/sh.exe` / `usr/bin/sh.exe`，再回退 `$SHELL` 与 PATH 的 `sh`）；`test/sqlrw.test.js`、`test/autofix.test.js`、`test/integ.js` 改用该 helper，修复 `sh` 不在 PATH 时夹具仓库未初始化、扫描为空导致崩溃的问题。
- `test/integ.js`：修复 T-INTEG-12「无 LEAK 类」分支引用未定义变量（`rr`/`wroteIgnore`/`isExpired`）的 ReferenceError。
- `test/run.js`：T-VERIFY-B/D 的 `--test-cmd=true/false` 改为 `node --version` / `node -e "process.exit(1)"`，兼容 Windows cmd（无 true/false 内建命令）。
- 验证：`npm test` 全量 exit 0（sqlrw 16/0、run 124/0、enh 45/0、builtin 8/0、dispose-ext 3/0、ratch3 7/0、ci 14/0、regress 24/0、patchgate 150/0）。

### 动态选测子目录修复与 CFD 配置实测（ROADMAP 近期项 2 推进）
- `gate.js`：`--repo` 指向 git 子目录时，动态选测按 effRoot 相对路径定位模块/测试类（diff 路径仍为仓库根相对）。
- `test-selection.js`：`auto` 模式下变更文件属于聚合根模块（`.`）时走 `fallback_cmd`，无 fallback 则 fail-closed（不再生成 `-pl` 空参数命令）。
- `ledger.js`：锁文件竞争在 Windows delete-pending 时可能抛 `EPERM/EACCES/ENOENT`，与 `EEXIST` 一并按竞争重试。
- `test/patchgate.test.js`：新增 3 条回归断言（子目录 auto 选测、聚合根无 fallback fail-closed、有 fallback 走 fallback）→ 153/0；并发台账用例补充 writer 错误输出便于定位偶发失败。
- CFD 配置草案（本地临时克隆 `<tmp>/cfd-pg-dynsel`，分支 `patchgate-dynsel`，未提交/未推送）：`patchgate.yml` 切换为 `tests.selection.mode: auto`（`module_marker: pom.xml`、`cmd_template: mvn -B -pl {module} test -Dtest={tests} -DfailIfNoTests=false`、`fallback_cmd` 跑 cfd-common-core 5 个测试类），workflow 改 `repo: backend`，并同步 vendored `tools/patchgate/`。
- 真实 CFD 克隆本地实测（3 场景 PASS + 1 负向）：多模块补丁（`MqNaming.java` + `PaymentRouteScorer.java`）→ 自动选出 2 条模块测试命令，15 用例通过（59s）；无对应 `*Test` 的 `UserContext.java` → `-Dtest=*` 跑 cfd-common-core 全量 23 用例（27s）；`backend/README.md` → `fallback_cmd` 23 用例（27s）；`backend/src/checkstyle/checkstyle.xml` → `FORBIDDEN_PATH` exit 7（27s）。
- 已推送 `kusajin/CFD` 分支 `patchgate-pr-gate`（commit `63351d35`），PR #2 远端 run `52737778711` **PASS exit 0**：`test_selection.mode=auto` 产出 1 条 `fallback` 命令，真实 Maven 23 用例通过、无违规、无新增高危；PR 评论 `✅ PASS`、commit status `PatchGate/verify=success`、artifact `patchgate-report` 9445 bytes、台账 `mr_id=2`。同 commit `CI` workflow 失败于存量 `Checkstyle & PMD` 步骤（`a865a532` 同样失败）。
- 远端模块级 auto 选测验证（探针 PR #4 `patchgate-dynsel-probe`，改 `MqNaming.java` + `PaymentRouteScorer.java`，验证后已关闭未合并、分支已删）：首次 run `52740530805` FAIL exit 4——fresh GitHub runner 无 `com.cfd:*` 本地快照，`-pl payment-service` 单独执行报 `Could not find artifact com.cfd:cfd-common-core:jar:1.0.0-SNAPSHOT` 等；修复为 `cmd_template: mvn -B -pl {module} -am test -Dtest={tests} -DfailIfNoTests=false -Dsurefire.failIfNoSpecifiedTests=false` 且 `forbidden_test_cmd_flags` 移除 `-am`（本地先遇上游模块 `No tests matching pattern ... were executed`，补 surefire flag 后本地多模块 15 用例 PASS 98s）。修复后 run `52741443866` **PASS exit 0**：auto 选出 3 条命令（`fallback` 23 + `cfd-common/cfd-common-core` `MqNamingTest` + `cfd-services/payment-service` `PaymentRouteScorerTest`），`Tests run=38 Skipped=0`，PR 评论 `✅ PASS`、status `PatchGate/verify=success`、artifact 10124 bytes、台账 `mr_id=4`。
- 同一修复已推进 `patchgate-pr-gate`（commit `9a258ce2`），PR #2 复跑 run `52742020657` **PASS exit 0**（`fallback` 23 用例，policy sha256 `94a204ba…`，`run_id=20261230113829-6b68b5`，artifact 9509 bytes，台账 `mr_id=2`）。
- CFD 存量 CI 修复 PR #5（分支 `fix/ci-tenant-tests`，基于 `main` `92616330`，commit `0db14280` + `f6838e42` + `cd59cc61`，29 文件 +260/−9）：`ci.yml` 静态分析改走 `test-compile` 生命周期（fresh runner 可解析同仓 SNAPSHOT）、SpotBugs 步骤前置 `test-compile`、`setup-node` 补 `cache-dependency-path: frontend/package-lock.json`；8 个服务模块新增 `LegacyTenantContextExtension`（旧默认租户 1L/null 用户语义）；`CacheGuardAspect` 匿名上下文改用租户占位 `none`；`LogicDeleteTest` 注册 `CfdMetaObjectHandler`；`MybatisPlusAutoConfiguration` 补 `OptimisticLockerInnerInterceptor`。本地模拟 fresh maven repo 全量测试 38 模块全绿（4m44s）；远端 CI run `52867075124` **success**（build-and-test 11m25s + frontend-check 48s）。

### 文档体系
- 新增 `PROGRESS.md`（进度总览：能力表、真实远端验证、已知边界）。
- 新增 `ROADMAP.md`（后续计划与长期发展规划：阶段路线、近期/中期/长期三档、壁垒分层、开放问题）。
- 新增 `DECISIONS.md`（ADR 决策记录，ADR-001 ~ ADR-013）。
- 新增 `docs/QUICKSTART.md`（5 步接入新项目）。
- `README.md` 顶部加 `PROGRESS.md`/`ROADMAP.md` 入口；目录树补新文件；结尾过期「下一步」改为指向 `ROADMAP.md`。
- 修正 `ROADMAP.md` 内部引用错位（§1 → §2.3）。

### 误报治理（P0-1，FR-16）
- 内置 `secret-entropy` 新增代码片段过滤（三元/拼接/正则字面量/带空白片段），新增 `_hasCjk`、`_isPlaceholder`、`scanStringLiterals`。
- `rules/common/secret.json` 的 `secret-hardcoded` 正则收紧（`[^"'\s]{6,}`），避免中文说明串误报。
- policy 新增 `suppressions[]`（ruleId/file glob + line/reason/expires，报告 `suppressed` 留痕）与 `scanners[].mode: enforce|advisory`。
- `test/enh.test.js` 新增 T-FP-39/40/41/42 → 45/0。

### 真实 CI 试运行（P0-2）与远端 PR 门禁
- 本地 CI 试运行脚本 `scripts/ci-trial.js`：真实 CFD 克隆上 PASS/作弊/无效目标/缺报告四场景全通过。
- 真实 GitHub Actions（`kusajin/CFD`）：
  - PR #1 机制验证通过（修复 composite action 路径错误 + POSIX 大 JSON 截断）。
  - PR #2 diff 模式 PR 门禁通过（修复 `rules.lock` CRLF/LF 跨平台摘要不一致；升级为真实 scoped Maven 测试；固定 JDK 17；补测试失败诊断输出；修复脱敏漏洞）。
  - PR #3 违规探针（已关闭）：暴露并修复 composite action 两个 FAIL 路径缺陷（FAIL 时评论/status 被跳过；真实 exit 7 被降级为 3）。
- 最终 PR #2 run `52670848204` success；PR #3 run `52662181062` FAIL exit 7 正确。

### PR diff 模式（FR-17）
- 新增 `targets.mode: diff`：任意 PR diff 校验「无新增高危 + 测试通过 + 无策略违规」；显式目标仍走补丁前命中校验。
- 配套 `examples/policy.pr-diff.yml`、`ci/github-actions/example-pr-gate.yml`。

### 提准闭环与 A/B 基准（FR-14 / FR-15）
- `patchgate brief`（脱敏证据简报）、`diagnose`（结构化失败诊断）、`loop`（有界重试 + 熔断）、`ledger stats`（提准度量）。
- `patchgate bench`（同一补丁双跑 A/B：直合 vs 门禁）。
- 真实 CFD A/B：3 缺陷 × 3 变体 → 直合 9/9、门禁 3/9、拦截 6/9、误拒 0。

### 台账与签名（FR-13）
- JSONL 哈希链 + HMAC-SHA256 签名；`ledger list/verify/stats`；记录 `checks`/`loop_id`/`round`。

### 测试
- `test/patchgate.test.js` 增至 99 断言；`test/enh.test.js` 45 断言；根仓库 `npm test` 全通过。

### 工程加固与提准工具链（2026-12-30 续）
- 核心代码审查修复 10 项缺陷（新增高危按计数差、台账写失败 fail-closed、禁用测试标志统一、pack 安全不变量透传、默认锁路径、重命名测试文件绕过、注释断言抵消、多模块 Skipped 汇总、pack 禁改标志合并、目标过宽子串匹配），并收口 3 项遗留风险（台账跨进程文件锁、`suppressions[].expires` 严格校验 fail-closed、测试超时杀整棵子进程树）。
- 新增 `tests.selection` 动态选测（`mapping`/`auto`）、findings 来源模板、多日 MR 台账观测（`--mr` / `ledger label` / `ledger observe` / 误报标注 sidecar / CI 注入 MR ID）。
- 新增 `patchgate cross` 多模型交叉验证与 `policy.models` 约束（FR-09）：多 fixer 同门禁、独立 verifier 只可否决、fail-closed、补丁共识与置信度矩阵；文档见 `docs/多模型交叉验证.md`，示例见 `examples/cross-spec.yml`。
- 新增一键脚本 `scripts/cross.js`（+ `cross.sh` / `cross.cmd` / `npm run cross`）：默认 spec/out/ledger、`--init` 模板复制、环境变量配置、摘要与产物路径输出、退出码透传；+3 条回归断言（`patchgate 150/0`）。

---

## 2026-12-29

### MVP 实现（FR-01 ~ FR-10）
- 新建 `PatchGate/` 种子工程，复制可复用 galamoth v0.2.26 代码/测试/规则/agents/CI。
- 实现 `patchgate run`：隔离 git worktree、策略即代码（零依赖 YAML + JSON Schema）、目标级前/后扫描、测试执行与防假绿、红→绿回放、防乱改、裁决与回滚、JSON/MD 报告、`payment-v0` pack。
- 外部扫描器 SARIF 适配 + 官方预设（semgrep/gitleaks/trivy/osv）；fail-closed。
- 报告脱敏、PR 摘要、GitHub/GitLab CI 模板。
- 真实 CFD 克隆上的端到端验证（PASS / 作弊 FAIL / 无效目标 FAIL / 缺报告 fail-closed）。

### 种子工程搭建
- 复制 `src/`、`rules/`、`agents/`、`ci/`、`test/`、`docs/` 到 `PatchGate/`。
- 新建 `PatchGate/README.md`、`package.json`；继承测试通过。

---

## 2026-12-28 及之前（背景）

- 审计 `docs/CFD-审计修复闭环_总汇与操作流程.md`：修正错误诊断（verify 认 `decisions.json`）、版本号 `v0.2.25 → v0.2.26`、补充雷A/B/C 与 AI 准确性规则。
- 创建 `docs/PRD-PatchGate-AI改码独立验收门.md`（扩展至 §31）。
- 创建 `PatchGate/` 目录并放入 PRD 与可复用代码。
