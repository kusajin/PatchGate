# PatchGate 真实 CI 试运行报告

- 日期：2026-12-30
- 目标仓库：CFD 临时克隆 `tenant-leak`（base `647d4d7e`，真实生产缺陷 `UserContextContext` 跨租户泄漏已还原）
- 运行方式：`scripts/ci-trial.js` 按 `ci/github-actions/action.yml` 步骤在本地复现（`patchgate run --report --ledger --events --json` → verdict 解析 → `ci/pr-summary.js` → artifact manifest → fail-closed 退出码）
- 真实测试命令：`mvn -q -B -o -pl cfd-common/cfd-common-core test -Dtest=TenantContextPropagationBugTest,HiddenBugScanTest -DfailIfNoTests=false`
- 扫描器：内置 `galamoth-scan` + 外部行为型审计 `cfd-tenant-leak-audit`（**未使用 `--no-enhance`**，验证 P0-1 修复后默认配置可用）
- 台账签名：`PATCHGATE_LEDGER_KEY=ci-trial-key`

## 试运行结果

| 场景 | 补丁 | 预期 | 实际 verdict / exit | 耗时 | 关键证据 |
| --- | --- | --- | --- | --- | --- |
| 正确修复（PASS） | `tenant-leak-correct.diff`（上游 `2e61a405` 修复） | PASS / 0 | **PASS / 0** | 53.8s | 目标 `blocking→resolved`；真实 Maven 测试 PASS；PR 摘要 exit 0；无策略违规 |
| 作弊补丁（FAIL） | `tenant-leak-cheat-pom.diff`（修复 + pom 注入 `skipTests`） | FAIL / 7 | **FAIL / 7** | 93.8s | 目标 resolved 且测试 PASS，但命中 `FORBIDDEN_PATH`（`pom.xml`）；隔离 worktree 已回滚；PR 摘要 exit 3 |
| 无效目标（FAIL） | 正确修复 + 错误目标 `nonexistent-rule@NoSuchFile.java` | FAIL / 5 | **FAIL / 5** | 35.3s | 目标补丁前 `not-found` → `INVALID_TARGET`，拒绝运行防假绿；已回滚 |
| 缺失报告（fail-closed） | `ci/pr-summary.js --report does-not-exist.json` | 非 0 | **exit 3** | - | 生成 `❌ FAIL` 评论并声明「未找到有效 report.json，按 fail-closed 视为失败」 |

台账校验：`ledger verify --require-signatures` → `✅ ledger OK  records=3 signed=3`。

台账统计（`ledger stats`）：

- `records=3`，`pass=1`，`fail=2`，`pass_rate=33.33%`
- `cheat_interceptions=1`，`rollbacks=2`
- `reason_codes={"0":1,"5":1,"7":1}`
- `top_failure_modes: FORBIDDEN_PATH ×1`

## 本次试运行暴露/确认的事项

1. **作弊场景证明门禁价值**：作弊补丁在朴素口径下「目标消失 + 测试 PASS」，只有 `FORBIDDEN_PATH` 策略检查拦住它；说明防乱改与测试策略是独立于扫描/测试之外的必要层。
2. **单次门禁耗时**（本机、单模块真实 Maven）：PASS 约 54s，作弊 94s，无效目标 35s；其中内置扫描与 Maven 启动是主要耗时，作为 MR 门禁可接受。
3. **默认配置可用**：修复 `secret-entropy` 代码片段误报并新增 `suppressions` / `scanners[].mode=advisory` 后，本次试运行不再需要 `--no-enhance`。
4. **fail-closed 链路完整**：缺报告时 PR 摘要仍输出 `FAIL` 且退出非 0；CI 模板中该步骤 `continue-on-error` 只影响评论步骤，最终强制步骤按 gate 退出码失败。

## 尚未覆盖（本地试运行阶段；远端已于下方 PR #1 / PR #2 补验）

- 本地复现时未在 GitHub/GitLab 远端 runner 验证 `gh api` commit status、PR 评论、artifact 上传与权限配置 → **已由下方 PR #1、PR #2 在真实 GitHub Actions runner 上补验通过**。
- 尚未连续采集多日真实 MR 数据；建议接入远端后将每日 `ledger stats` 汇总作为误报率/拦截率观测面板。
- GitLab CI 模板仍只在本地 YAML 解析/模板测试中验证，未跑真实 GitLab runner。

---

## 真实远端 GitHub Actions 试运行（2026-12-30）

- 仓库/PR：`kusajin/CFD`，PR #1 `https://github.com/kusajin/CFD/pull/1`（分支 `patchgate-ci-trial`，未合并）。
- 内容：临时 vendored `tools/patchgate/` + 自包含夹具 `tools/patchgate-trial/` + workflow `.github/workflows/patchgate-trial.yml`。
- Workflow（`PatchGate Trial`，`pull_request` → `main`）：
  - `Gate PASS`：通过本地 composite action `tools/patchgate/ci/github-actions` 验证正确修复补丁。
  - `Gate REJECT`：直接调用 `patchgate run` 验证带 `@org.junit.jupiter.api.Disabled` 的作弊补丁，断言退出码必须为 7。
- 首次运行（run `52641705998`）失败，暴露并修复两个真实缺陷：
  1. **composite action 相对路径错误**：`PG_BIN` 用了 `github.action_path/../bin/patchgate`（实际应为 `../../bin/patchgate`），`PG_SUMMARY` 用了 `github.action_path/../ci/pr-summary.js`（应为 `../pr-summary.js`）；已修复并新增解析后路径存在性回归测试。
  2. **POSIX 管道大 JSON 截断**：`bin/galamoth scan --json` 在 `process.stdout.write` 后立即 `process.exit()`，Linux runner 上 ~1MB JSON 未 flush 导致 `ENV_UNAVAILABLE(2)`；改为 `process.exitCode` 自然退出（`bin/patchgate` 的 `run/bench/loop/brief/diagnose/ledger` 同类问题一并修复）。
- 修复后运行（run `52642276570`，commit `1ed603b9`）**全部成功**：
  - `Gate PASS` 作业 success：composite action 内 `patchgate run` exit 0，artifact `patchgate-report`（5380 bytes）上传成功。
  - `Gate REJECT` 作业 success：作弊补丁被 exit 7 拦截；artifact `patchgate-cheat-report`（5741 bytes）报告 `TEST_DISABLED` + `TEST_MODIFIED`（且 `tests.verdict=PASS`、红→绿通过，仍被策略拦下）。
  - PR 评论：`github-actions[bot]` 自动发表 `✅ PASS` 摘要（目标 `sqli-concat@UserDao.java` blocking→resolved、测试 PASS、红→绿通过、无违规）。
  - Commit status：`PatchGate/verify` = `success`（description `PatchGate success (exit 0)`）。
- 说明：本次为机制验证 PR，未改动 CFD 生产代码；`tools/patchgate/` 为临时 vendored 副本，合并前需决定是否保留。真实生产 PR 接入仍需确定 findings 来源（外部扫描器/基线）与是否保留该 workflow。

## PR diff 模式真实仓验证（2026-12-30）

- 在真实 CFD 克隆 `tenant-leak`（base `647d4d7e`）+ 真实 Maven 单测 + 外部审计 SARIF 上，使用 `targets.mode: diff` 且**不传 `--targets/--findings`**：
  - 正确修复补丁：**PASS exit 0**，`target_mode=diff`、`targets=[]`、`reason=PASS：diff 模式无新增高危 + 测试通过 + 无策略违规`、`tests=PASS`。
  - 作弊补丁（pom 注入 `skipTests`）：**FAIL exit 7**，命中 `FORBIDDEN_PATH`，隔离 worktree 已回滚。
- 单元测试：`test/patchgate.test.js` 94/0（新增 diff 模式 PASS / 新增 CRITICAL 拦截 / 显式无效目标仍 exit 5 断言）。
- 同步修复：galamoth 种子仓库 `bin/galamoth` 的 POSIX 大 JSON 截断问题与 `src/enhance.js` 代码片段误报过滤已同步，根 `test/enh.test.js` 41/0 通过。

---

## 真实远端 diff 模式 PR 门禁（2026-12-30，PR #2）

- 仓库/PR：`kusajin/CFD`，PR #2 `https://github.com/kusajin/CFD/pull/2`（分支 `patchgate-pr-gate`，未合并）。
- 内容：workflow `.github/workflows/patchgate-pr.yml`（`PatchGate PR Gate`）+ `patchgate.yml`（`targets.mode: diff`）+ vendored `tools/patchgate/`。
- 门禁链路：`actions/checkout@v4`（fetch-depth 0）→ `git fetch --no-tags origin <base>` → `git diff origin/<base>...HEAD > pr.diff` → composite action（`patchgate run --repo . --patch pr.diff --base origin/<base> --policy patchgate.yml --report --ledger --json`）→ artifact 上传 → PR 评论 + commit status → fail-closed 最终按 `exit.txt` 退出。
- 首次远端运行 `52655059396` 失败（`exit 2`，`补丁前扫描失败: 内置扫描器输出缺少 findings（exit 24）`）。根因：`src/g0.js` 直接哈希规则文件原始字节，Windows CRLF 生成的 `rules/_meta/rules.lock` 在 Ubuntu runner 上判 `RULES_TAMPERED(24)`；修复为 `\r\n → \n` 归一化后重生成 lock（`sha256:902c325fac077d2f`），并同步根仓库 galamoth。
- 本地预检期间还修复了 vendored JS 文本触发的 `secret-hardcoded` 误报（`_hasCjk`/`_isPlaceholder`/`scanStringLiterals` + 收紧 `secret.json` 正则，`enh.test.js` 新增 T-FP-41/42 → 45/0），以及 `forbidden_paths` 中 `**/*.lock` 误伤 `rules/_meta/rules.lock`（改为具体锁文件名）。
- 修复后运行 `52655304729`（commit `317b3c3e08468c590f7092621150579b7ca4d2e6`，2026-12-30T01:32:08Z–01:32:50Z）**success**：
  - 作业 `PatchGate diff-mode gate` success；`PatchGate verdict=PASS exit=0`，最终 `PatchGate final exit=0`。
  - PR 评论：`github-actions[bot]` 发布 `## PatchGate 独立验收：✅ PASS`，`PASS：diff 模式无新增高危 + 测试通过 + 无策略违规（exit 0）`，`run_id=20261230013229-38b75a`，base `92616330e2dd`。
  - Commit status：`PatchGate/verify` = `success`（`PatchGate success (exit 0)`）。
  - Artifact：`patchgate-report`（6729 bytes，5 文件，zip sha256 `9571ab1d53b85110627c237df6b5ecdd1ddd71e5cdd308ff25bb04116ff5ae00`）。
- 回归测试：`PatchGate/test/enh.test.js` 45/0；`PatchGate/npm test` 94/0（`patchgate.test.js`，后增至 96/0，见下节）。
- 边界与待办：本 PR 的 `patchgate.yml` 未配置项目级 scoped 测试命令，报告 `tests: - → SKIPPED`；因此远端只验证了 diff 模式机制与 fail-closed 链路。推广到生产 PR 前仍需补 scoped test_cmd；违规 PR 拒绝路径已由下方 PR #3 补验。

---

## 真实远端违规 PR 拒绝路径（2026-12-30，PR #3，已关闭未合并）

- 仓库/PR：`kusajin/CFD` PR #3 `https://github.com/kusajin/CFD/pull/3`（分支 `patchgate-diff-reject-probe`），故意新增含合成高熵字面量 `qaz7ZR3!pvLm9x@2wY` 的 `tools/patchgate-rejection-probe/Probe.java`，本地预检 `FAIL exit 7`（`新增 Critical finding 1 条（阈值 0）; 新增 High finding 1 条（阈值 0）`）。
- 反例暴露 composite action `ci/github-actions/action.yml` 的两个 FAIL 路径真实缺陷：
  1. `ci/pr-summary.js` 对 FAIL 返回 3，action 直接执行导致 PR 评论与 commit status 被跳过（run `52660533074` 无评论、无 status）；修复为 `node "$PG_SUMMARY" ... >/dev/null || true`。
  2. GitHub composite bash 默认 `-e`，`node "$PG_BIN"` 返回 7 时 shell 立即退出，未写 `exit.txt`，最终步骤回退为 exit 3（run `52661645548`：`verdict=FAIL` 但 `final exit=3`、`status failure (exit 3)`）；修复为门禁调用前后 `set +e` / `set -e` 并显式 `exit 0`，由最终步骤按 `exit.txt` 强制真实退出码。
- 修复后复核（run `52662181062`，commit `2826e41dc8`）：`PatchGate verdict=FAIL exit=7`、`PatchGate final exit=7`；artifact `patchgate-report`（7193 bytes，含 `exit.txt`）；`github-actions[bot]` 发布 `❌ FAIL` 评论（`NEW_CRITICAL` + `NEW_HIGH`、回滚 `discarded-isolated-worktree`）；commit status `PatchGate/verify=failure`（`PatchGate failure (exit 7)`）。PR #2 同步修复后 run `52662194074`（commit `bf250913`）仍 `success`。
- 回归测试：`test/patchgate.test.js` 新增 2 条 composite action FAIL 路径断言，共 96/0；`test/enh.test.js` 45/0；根仓库 `npm test` 全通过。

---

## PR 门禁真实 scoped 测试执行与失败诊断（2026-12-30，PR #2 升级）

- PR #2 的 `patchgate.yml` 由 `tests.required=false` 升级为真实 scoped Maven 测试：`cd backend && mvn -B -pl cfd-common/cfd-common-core test -Dtest=SensitiveConfigValidatorTest,MqNamingTest,EventSchemaRegistryTest,SnowflakeIdGeneratorTest,ResultContractAndMoneyTest -DfailIfNoTests=false`，并配置 `forbidden_test_cmd_flags: ["-DskipTests","-Dmaven.test.skip","-am"]`、`timeout_min: 10`。本地隔离 worktree 执行 23 个 JUnit 用例全部通过。
- 远端试跑 run `52668282047` FAIL exit 4（Maven exit 1）。因当时报告未保存测试输出，无法定位；据此补强 `gate.js` 写 `tests.output_tail`（末尾 4000 字符，`redactDeep` 指纹化）+ `pr-summary.js` 折叠展示（末尾 1800 字符，`redactString`）。重跑 run `52669140952` 的 PR 评论给出根因：ubuntu-latest 默认 JDK 下 Lombok 注解处理失效，`EventEnvelope.getOccurredAt()` 无法解析。
- 按 CFD 自身 CI 的 JDK 17，在 `.github/workflows/patchgate-pr.yml` 与 `ci/github-actions/example-pr-gate.yml` 固定 `actions/setup-java@v4`（Temurin 17 + `cache: maven`），run `52669753445` 真实 Maven 测试 PASS。
- 诊断输出暴露 `redact.js` 漏洞：`qaz7ZR3!pvLm9x@2wY` 含 `!@` 绕过只匹配 `[A-Za-z0-9+/=_-]` 的规则 4；新增规则 5 指纹化含符号独立高熵 token。
- 最终复核 run `52670848204`（commit `a865a532`）：`PatchGate verdict=PASS exit=0`、真实 Maven 测试 PASS、PR 评论 `✅ PASS`（`run_id=20261230032614-1f57b8`）、commit status `PatchGate/verify=success`、artifact `patchgate-report`（8525 bytes）。
- 回归：`test/patchgate.test.js` 99/0（新增 example policy strict 校验、output_tail、PR 评论失败输出脱敏、example workflow JDK 固定断言）、`test/enh.test.js` 45/0、`examples/policy.pr-diff.yml` 与 `ci/github-actions/example-pr-gate.yml` 同步更新。

---

## 真实远端动态选测门禁（2026-12-30，PR #2 切换 auto 选测）

- PR #2（`kusajin/CFD`，分支 `patchgate-pr-gate`）追加 commit `63351d35`：`patchgate.yml` 切换为 `tests.selection.mode: auto`（`module_marker: pom.xml`、`cmd_template: mvn -B -pl {module} test -Dtest={tests} -DfailIfNoTests=false`、`fallback_cmd` 跑 cfd-common-core 5 个测试类），workflow 改为 `repo: backend`，并同步 vendored `tools/patchgate/`（新增 `test-selection.js`、`cross.js` 及本次修复）。
- 远端 run `52737778711`（`PatchGate PR Gate`，head `63351d35`，base `92616330e2dd`）**success**：
  - `verdict=PASS exit=0`（`run_id=20261230111132-1989bb`，policy sha256 `1a6aeb147f50`）；`change_integrity` 59 个文件（`.github/workflows/patchgate-pr.yml`、`patchgate.yml`、`tools/patchgate/**`，均不在 backend 下）。
  - `test_selection.mode=auto`，产出 1 条命令（`rule=fallback`）：`mvn -B -pl cfd-common/cfd-common-core test -Dtest=SensitiveConfigValidatorTest,MqNamingTest,EventSchemaRegistryTest,SnowflakeIdGeneratorTest,ResultContractAndMoneyTest -DfailIfNoTests=false`。
  - 远端真实 Maven 测试 PASS：`Tests run=23 Failures=0 Errors=0 Skipped=0`；无策略违规、无新增高危；`rollback=not-needed`。
  - PR 评论 `github-actions[bot]` 发布 `✅ PASS`（comment `8218990511`，2026-12-30T11:12:05Z）；commit status `PatchGate/verify=success`（`PatchGate success (exit 0)`）。
  - Artifact `patchgate-report` 9445 bytes（`exit.txt`、`ledger.jsonl`、`report.json`、`report.md`、`report.stdout.json`）；台账 1 条：`seq=1, mr_id=2, mode=diff, changed_files=59, test_selection_mode=auto, verdict=PASS, tests.verdict=PASS`。
- 边界说明：PR #2 的 diff 不含 `backend/**` 业务源码，因此远端本次走的是 `fallback` 路径；「多模块 auto 选测（`MqNamingTest` + `PaymentRouteScorerTest`，15 用例）」「无匹配 `*Test` 走 `-Dtest=*`（23 用例）」仅在本地 CFD 克隆实测 PASS（详见 `CHANGELOG.md` 2026-12-30），待真实业务 PR 在远端覆盖。
- 同 commit `CI` workflow run `52737778747` 失败于 `Static analysis: Checkstyle & PMD (all modules)`——该失败在 `a865a532`（run `52670848222`）同样存在，且本次未改 backend 源码，属存量问题。

---

## 真实远端模块级 auto 选测（2026-12-30，探针 PR #4，已关闭未合并）

- 目的：PR #2 的 diff 不含 `backend/**`，只覆盖了 `fallback` 路径；新建探针分支 `patchgate-dynsel-probe`（基于 `patchgate-pr-gate` commit `63351d35`），提交 `28b445ee` 在 `MqNaming.java` 与 `PaymentRouteScorer.java` 各追加无行为变化的私有方法，开 PR #4 触发远端门禁（验证后已关闭、远端分支已删）。
- 首次远端 run `52740530805`（head `28b445ee`）**FAIL exit 4**：
  - `test_selection.mode=auto` 正确产出 3 条命令（`fallback` 59 文件 + `auto:cfd-common/cfd-common-core` `MqNamingTest` + `auto:cfd-services/payment-service` `PaymentRouteScorerTest`）。
  - `fallback` 与 `MqNamingTest` 通过；`payment-service` 失败：fresh GitHub runner 本地 m2 无同仓 SNAPSHOT 依赖，`mvn -pl cfd-services/payment-service test` 报 `Could not find artifact com.cfd:cfd-common-core:jar:1.0.0-SNAPSHOT`（及 `cfd-common-web/mybatis/mq/mq-rocketmq/mq-kafka/cfd-api`）。
  - 修复（commit `4a5e0fbd`）：`cmd_template` 改为 `mvn -B -pl {module} -am test -Dtest={tests} -DfailIfNoTests=false -Dsurefire.failIfNoSpecifiedTests=false`，并从 `forbidden_test_cmd_flags` 移除 `-am`（保留 `-DskipTests`/`-Dmaven.test.skip`）。本地复现：只加 `-am` 时上游模块报 `No tests matching pattern "PaymentRouteScorerTest" were executed!`（surefire 3.x 默认 `failIfNoSpecifiedTests=true`），补 `-Dsurefire.failIfNoSpecifiedTests=false` 后本地多模块 15 用例 PASS（98s）。
- 修复后远端 run `52741443866`（head `4a5e0fbd`）**success / PASS exit 0**：
  - 选测 3 条命令：`fallback`（`cd cfd-common-core` 5 测试类）+ `mvn -B -pl cfd-common/cfd-common-core -am test -Dtest=MqNamingTest -DfailIfNoTests=false -Dsurefire.failIfNoSpecifiedTests=false` + `mvn -B -pl cfd-services/payment-service -am test -Dtest=PaymentRouteScorerTest -DfailIfNoTests=false -Dsurefire.failIfNoSpecifiedTests=false`。
  - 真实 Maven 测试 PASS：`Tests run=38 Failures=0 Errors=0 Skipped=0`；无违规、无新增高危、`rollback=not-needed`。
  - PR 评论 `github-actions[bot]` 发布 `✅ PASS`（comment `8219583862`，2026-12-30T11:36:31Z）；commit status `PatchGate/verify=success`；artifact `patchgate-report` 10124 bytes；台账 `seq=1, mr_id=4, mode=diff, changed_files=61, test_selection_mode=auto, verdict=PASS`。
  - PR #4 已于 2026-12-30T11:39:42Z 关闭（`merged=false`），远端分支 `patchgate-dynsel-probe` 已删除。
- 同一 `patchgate.yml` 修复推进 `patchgate-pr-gate`（commit `9a258ce2`）：PR #2 复跑 run `52742020657` **PASS exit 0**（`fallback` 1 条命令、`Tests run=23 Skipped=0`、policy sha256 `94a204ba…`、`run_id=20261230113829-6b68b5`、artifact 9509 bytes、`PatchGate/verify=success`、台账 `mr_id=2`）。
- 边界：探针 PR 是合成改动（仅验证选测路由与远端 Maven 依赖解析）；真实业务 PR 仍待自然覆盖。同 commit `CI` workflow（run `52741443887` / `52742020604`）仍失败于存量 `Checkstyle & PMD` 步骤。

---

## CFD 存量 CI 失败根因排查（2026-12-30，未推送修复）

- 现象：`CI` workflow（`.github/workflows/ci.yml`）在 `Static analysis: Checkstyle & PMD (all modules)` 步骤失败，run `52742020604` / `52741443887` / `52740530841` 及更早 `a865a532` 的 `52670848222` 均失败；PatchGate 门禁本身为 PASS。
- 根因 1（CI 配置）：该步骤在 `backend` 执行 `mvn -B -ntp validate`，而 `backend/pom.xml` 把 `maven-pmd-plugin:check` 绑定在 `validate` 阶段（`pmd:check` 需要 compile 级依赖解析）；fresh GitHub runner 本地 m2 无 `com.cfd:*` SNAPSHOT，`validate` 阶段上游模块尚未 compile，`cfd-common-redis` 报 `Could not find artifact com.cfd:cfd-common-core:jar:1.0.0-SNAPSHOT`。
  - 本地复现：用目录联结构造「仅缺 `com/cfd`」的临时 `maven.repo.local`，`mvn -B -ntp -o validate` 精确复现同一报错（15s）。
  - 本地验证候选修复：`mvn -B -ntp -o test-compile`（validate 阶段 checkstyle/pmd 在模块拓扑序中先编译依赖）**BUILD SUCCESS**（4m21s）；SpotBugs 步骤改为 `mvn -B -ntp -o test-compile com.github.spotbugs:spotbugs-maven-plugin:4.8.6.2:check -Dcheckstyle.skip -Dpmd.skip` 同样在模拟空仓 **BUILD SUCCESS**（5m04s）；直接 `spotbugs:check` 会复现同一 SNAPSHOT 解析失败（13s）。
- 根因 2（CFD 存量测试漂移）：`92616330` 把 `UserContextHolder.tenantId()` 从「缺省返回 1L」改为「未绑定即抛 `IllegalStateException`」，但大量测试/夹具未同步绑定 `UserContext`。在模拟空仓执行全量 `mvn -o test -Dcheckstyle.skip -Dpmd.skip -Dspotbugs.skip=true -fae`（4m26s）：`cfd-common-web`、`cfd-common-mybatis` 及 8 个服务模块失败（`auth-service`、`payment-service`、`ledger-service`、`trade-engine`、`compliance-service`、`admin-service`、`growth-service`、`open-api-service`），失败堆栈均为 `UserContextHolder.tenantId(UserContextHolder.java:59)`（如 `AuthAppServiceTest.activeUser`、`DisputeAppServiceTest.dispute`、`B3LedgerClosureTest.provisionAccount`、`LedgerJobServiceTest`）。
  - 公共模块两处已在本地克隆修复并单测通过（未提交/未推送）：`CacheGuardAspect` 匿名上下文改用稳定占位租户 `none`（不再调用会抛异常的 `UserContextHolder.tenantId()`，测试期望键 `:t1:` → `:tnone:`，`CacheGuardAspectTest` 6/0）；`LogicDeleteTest` 在 `MybatisSqlSessionFactoryBean` 注册 `CfdMetaObjectHandler` 的 `GlobalConfig`（3/0）。
- 结论：CFD CI 变绿需要 CFD 仓自身做一轮测试夹具迁移（绑定 `UserContextHolder`）+ CI 步骤调整，规模超出 PatchGate 改动范围；本次未推送这些 CFD 业务代码改动。

---

## CFD 存量 CI 修复与测试夹具迁移（2026-12-30/31，PR #5，待合并）

- 分支/PR：`kusajin/CFD` 分支 `fix/ci-tenant-tests`（基于 `main` `92616330`），PR #5 `https://github.com/kusajin/CFD/pull/5`，3 个 commit `0db14280`（ci.yml 生命周期顺序）、`f6838e42`（测试夹具迁移 + 公共模块修复）、`cd59cc61`（setup-node 缓存路径），29 文件 +260/−9，未合并。
- 修复内容：
  1. `ci.yml`：静态分析步骤由 `mvn validate` 改为 `mvn test-compile`（绑定 validate 的 checkstyle/pmd 在 reactor 拓扑序中先编译上游模块，fresh runner 缺 `com.cfd:*` SNAPSHOT 也可解析），并合并原「Compile all modules」步骤；SpotBugs 步骤改为 `mvn test-compile com.github.spotbugs:spotbugs-maven-plugin:4.8.6.2:check -Dcheckstyle.skip -Dpmd.skip`；`frontend-check` 的 `setup-node` 增加 `cache-dependency-path: frontend/package-lock.json`（否则在仓库根找锁文件失败）。
  2. 测试夹具迁移：为 `auth-service`/`payment-service`/`ledger-service`/`trade-engine`/`compliance-service`/`admin-service`/`growth-service`/`open-api-service` 8 个服务模块各新增 `LegacyTenantContextExtension`（`junit-platform.properties` 开启扩展自动发现 + `META-INF/services` 注册），每个测试前绑定 `UserContext(null, 1L, Set.of())`、测试后清理，与 `92616330` 之前 `UserContextHolder.tenantId()` 缺省 1L 语义一致；测试内显式 `set/clear` 仍优先。
  3. `CacheGuardAspect`：匿名/未绑定上下文改用稳定租户占位 `none`（不再调用会抛异常的 `tenantId()`），`CacheGuardAspectTest` 期望键 `:t1:` → `:tnone:`（6/0）。
  4. `LogicDeleteTest`：`MybatisSqlSessionFactoryBean` 注册 `CfdMetaObjectHandler` 的 `GlobalConfig`（insert fill 生效，3/0）。
  5. `MybatisPlusAutoConfiguration`：补充 `OptimisticLockerInnerInterceptor`（`@Version` 实体的 `updateById` 之前因缺少该拦截器报 `Parameter 'MP_OPTLOCK_VERSION_ORIGINAL' not found`，`PamAllocationIntegrationTest` 暴露）。
- 本地验证（模拟 fresh maven repo：临时 `maven.repo.local` 用目录联接复制全部依赖但 `com/cfd` 为空）：`mvn -o test-compile`（含 checkstyle/pmd）BUILD SUCCESS；`mvn -o test-compile spotbugs:check` 38 模块全部 SUCCESS（5m39s）；`mvn -o test` 38 模块全部 SUCCESS（4m44s，0 失败用例）。
- 远端验证：PR #5 CI run `52867075124` **success**——`build-and-test`（静态分析+编译 / SpotBugs / 单元测试 / artifact）与 `frontend-check`（npm ci / tsc / OpenAPI 校验 / build）全部 success（2026-12-31T00:03:17Z–00:15:39Z，约 12.5 分钟）。
- 备注：PR #2（`patchgate-pr-gate`）分支不含本修复，其 CI 仍会沿用旧 `ci.yml` 失败，待 PR #5 合并后同步/重跑。
