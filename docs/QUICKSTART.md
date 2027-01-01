# PatchGate 接入新项目 Quickstart（5 步）

- 更新：2026-12-30
- 适用：任意 git 仓库（示例用 Java/Maven，其他语言替换测试命令即可）。
- 前提：Node.js ≥ 18；目标仓库已安装 git；可选外部扫描器（semgrep/gitleaks/trivy/osv）需已安装。

---

## 第 1 步：选定接入模式

| 场景 | 模式 | 是否需要目标 finding |
| --- | --- | --- |
| 已知某个漏洞/缺陷要验收（「修没修好」） | `resolve`（默认） | 需要 `--targets` 或 `--findings` |
| 任意 PR 门禁（「没引入新债」） | `diff`（`targets.mode: diff`） | 不需要 |

> 提示：`resolve` 要求补丁前目标已存在且阻断，否则 `INVALID_TARGET(5)`（防假绿）。`diff` 只证明未引入新增高危，**不证明修对了缺陷**。

---

## 第 2 步：写一份 `patchgate.yml`

在目标仓库根目录新建 `patchgate.yml`（可参考 `examples/policy*.yml`）。

**最小 diff 模式示例：**

```yaml
version: 1
targets:
  mode: diff

scanners:
  - id: galamoth-scan

tests:
  required: true
  timeout_min: 10
  cmd: "mvn -B -pl <affected-module> test -Dtest=<ScopedTest> -DfailIfNoTests=false"
  forbid_skipped: true
  forbid_modify_existing_tests: true
  forbidden_test_cmd_flags: ["-DskipTests", "-Dmaven.test.skip", "-am"]

forbidden_paths:
  - "**/pom.xml"
  - "**/build.gradle*"
  - ".github/**"
  - "**/package-lock.json"
  - "**/pnpm-lock.yaml"
  - "**/yarn.lock"

thresholds:
  max_new_critical: 0
  max_new_high: 0

rollback:
  mode: auto
```

**resolve 模式**额外需要目标 finding 来源（补丁前必须命中且阻断，否则 `INVALID_TARGET(5)`）：

| 来源 | 用法 | 适用场景 |
| --- | --- | --- |
| 命令行直接指定 | `--targets "ruleId@file,ruleId2@file2"` | 已知少量目标，快速验收 |
| Manifest JSON | `--findings examples/findings.manifest.json` | 基线/工单系统导出的目标清单，支持 `targets[]`（字符串或 `{ruleId,file,line}`）、`items[]`、`bundles[]` |
| SARIF 2.1.0 | `--findings examples/findings.sarif.json` | Semgrep / CodeQL / Gitleaks / Trivy 等外部扫描器产出，或 CI 中先跑扫描器再 `--out` 导出 |

CI 中推荐的做法：在门禁前用外部扫描器产出 SARIF（或由基线/工单导出 manifest），把该文件或目标列表传给 `patchgate run --findings`；`diff` 模式则无需目标，只验「无新增高危 + 测试通过 + 无策略违规」。模板见 `examples/findings.manifest.json` 与 `examples/findings.sarif.json`。

**动态选测（按变更文件自动决定跑哪些测试）**：把 `tests.cmd` 换成 `tests.selection`，可解决「一个固定 scoped 命令覆盖不了多模块 PR」的问题。支持两种模式，完整示例见 `examples/policy.dynamic-selection.yml`（mapping）与 `examples/policy.auto-selection.yml`（auto）：

| 模式 | 配置 | 适用 |
| --- | --- | --- |
| `mapping` | `rules: [{ when: "模块/**", cmd: "..." }]` | 模块边界清晰、希望精确控制各模块测试范围 |
| `auto` | `module_marker: pom.xml` + `cmd_template`（占位符 `{module}` `{module_dir}` `{tests}` `{file}`） | 模块多、遵循 `pom.xml` + `src/main`/`src/test` 约定，不想维护映射表 |

安全语义：任何变更文件未被规则/自动推断覆盖、模板渲染 token 含 shell 元字符、选测命令含禁用标志，一律 `exit 7` fail-closed（对应 `TEST_SELECTION_UNCOVERED` / `FORBIDDEN_TEST_FLAG`），绝不静默少跑测试；多条选测命令逐条执行并汇总，`red_green_required` 也对同一组命令回放。报告 `test_selection` 字段留痕每条命令、命中规则与覆盖文件。

> 关键字段说明：
> - `tests.cmd`：静态测试命令（未启用 `tests.selection` 时必填）；禁止 `-DskipTests` / `-Dmaven.test.skip` / `-am`。
> - `tests.selection`：动态选测配置（`mode: static|mapping|auto`）；启用 `mapping`/`auto` 时可省略 `tests.cmd`。
> - `tests.red_green_required: true`：要求红→绿回放（旧代码红、修复后绿）。
> - `forbidden_paths`：禁止 AI 乱改的路径（构建文件、迁移脚本、CI 配置等）。
> - `thresholds.max_new_critical/max_new_high`：新增高危阈值（默认 0）。
> - 未知字段会被拒绝运行（fail-closed），写错字段名会直接报错。

校验策略：

```bash
node bin/patchgate policy check patchgate.yml
node bin/patchgate policy schema   # 查看 JSON Schema
```

---

## 第 3 步：跑一次本地门禁（dry run）

准备一个补丁 `fix.diff`（`git diff` 输出），在隔离 worktree 上跑一次：

```bash
# diff 模式（不需要目标）
node bin/patchgate run \
  --repo <目标仓库> --patch fix.diff \
  --policy patchgate.yml \
  --base HEAD \
  --report out/report.json \
  --ledger out/ledger.jsonl \
  --json

# resolve 模式（需要目标）
node bin/patchgate run \
  --repo <目标仓库> --patch fix.diff \
  --targets "sqli-concat@UserDao.java" \
  --policy patchgate.yml \
  --report out/report.json \
  --ledger out/ledger.jsonl \
  --json
```

**findings 来源契约（resolve 模式推荐）**：生产 PR 的目标 finding 建议由权威扫描器产出，再统一归一化成 PatchGate 可消费的 targets manifest；空发现/坏 JSON/越界路径一律 fail-closed，不会当作「无问题放行」：

```bash
# 自动识别 SARIF 2.1.0（Semgrep）或 gitleaks / trivy / osv / semgrep 原生 JSON，也可直接校验 manifest
node bin/patchgate findings check <scanner-output.json> [--format auto|sarif|semgrep|gitleaks|trivy|osv|manifest] [--min-severity HIGH] --json
node bin/patchgate findings to-manifest <scanner-output.json> --min-severity HIGH --out out/findings.manifest.json

# 把归一化清单作为 --findings 输入；gitleaks 的 Secret/Match 明文在归一化阶段即被丢弃
node bin/patchgate run --repo <目标仓库> --patch fix.diff --findings out/findings.manifest.json --policy patchgate.yml
```

也可在 `patchgate.yml` 的 `scanners[]` 中配置 `semgrep/gitleaks/trivy/osv` 预设，让门禁在隔离 worktree 内补丁前/后各跑一次并直接生成发现（见 `examples/policy.multi-scanner.yml`）。

看结果：
- 退出码 0 = PASS；非 0 = 失败（见下方退出码表）。
- `out/report.json` 与 `out/report.md`：目标前后、扫描 diff、测试/红绿、策略检查、回滚动作。
- 原仓库保持干净；失败时隔离 worktree 已销毁。

**退出码速查：**

| 退出码 | 含义 | 处理建议 |
| --- | --- | --- |
| 0 | PASS | 通过 |
| 1 | 目标仍存在 | 修复不彻底，继续改 |
| 2 | 环境不可用 | 检查扫描器/工具链/依赖是否安装 |
| 3 | 输入非法 | 检查参数/策略文件 |
| 4 | 测试失败 | 看 `report.json` 的 `tests.output_tail` |
| 5 | 无效目标 | 目标补丁前不存在/不阻断，核对 target |
| 6 | 补丁应用失败 | 检查 diff 与 base 是否匹配 |
| 7 | 策略违规 | 看 `violations`（禁改路径/测试作弊/安全不变量/契约变更等） |
| 8 | 回滚失败 | 检查隔离 worktree 状态 |
| 9 | REVIEW（需人工评审） | 机械检查已通过；按 `human_review.triggers` 人审后 `patchgate review approve/reject <台账> --run-id <id>` 留痕 |

**人工评审开关（`human_review`）：**

```yaml
human_review:
  mode: auto          # auto=全自动（默认）；required=机械通过后必人审（exit 9）；on_risk=命中风险清单才人审
  risk_checks:        # on_risk 时触发人审的信号类别（默认全开）
    - CONTRACT_CHANGED        # 公共 API/路由/DTO/枚举签名变更（CI-05）
    - BEHAVIOR_SIDE_EFFECT    # 事务/锁/线程池/超时/缓存键/序列化变更（CI-12）
    - EVASION_SUSPECTED       # 疑似规避扫描：字符串拆分/压制注解/换规则复扫命中（CI-11）
    - SECURITY_INVARIANT_REVIEW  # 安全不变量 advisory 命中（CI-10）
    - RED_GREEN_COMPILE       # 红→绿回放遇编译失败（CI-08 口径收紧）
    - ARTIFACT_ANOMALY        # 超大文件等产物异常（CI-14）
    - TEST_MODIFIED           # 修改已有测试文件（tests.test_modification=advisory 时进人审清单）
```

**修改已有测试文件的模式（`tests.test_modification`）：**

```yaml
tests:
  test_modification: enforce   # enforce=硬阻断 TEST_MODIFIED exit 7（默认，防 AI 改测试作弊）
                               # advisory=不阻断，记入人审风险清单 TEST_MODIFIED；配合 human_review.on_risk → exit 9 REVIEW，人审 approve 留痕放行
```

审批留痕：`patchgate review approve|reject <ledger.jsonl> --run-id <id> --reason "..." --reviewer 名字`，写入与运行记录同一哈希链（支持 HMAC/Ed25519 签名）；`ledger list` 显示 `review=approve/reject/pending`；`ledger stats` 观测口径不受人审记录影响。

**防乱改新增检查（默认启用，见 PRD §20）：**
- `invariants`（CI-10，默认 enforce）：删除 `@PreAuthorize/@Secured` 等鉴权注解、`@CrossOrigin("*")`、`csrf().disable()`、新增空 catch、MD5/SHA-1/DES 降级、`@SuppressWarnings` 压制安全告警 → `SECURITY_INVARIANT_WEAKENED` exit 7；`mode: advisory` 只记录并进人审风险清单。
- `anti_evasion`（CI-11，默认 advisory）：换规则集独立复扫 + 字符串拆分/压制注解启发式 → 命中进人审清单；`mode: enforce` 直接 exit 7。
- `contract_check`（CI-05，默认 enforce，仅补丁含 .java）：public 方法删除/签名变更、类删除、继承变化、字段删除/类型变更 → `CONTRACT_*` exit 7。
- `artifact`（CI-14）：`forbid_symlink: true`（默认）时补丁含 symlink → exit 7；`max_file_bytes` 超限 → 进人审清单。
- `scope.default_deny: true`：未配置 `allowed_paths` 时所有改动按越界处理（CI-02 严格模式）。
- `thresholds.max_hunks`：hunk 数上限（CI-03）。

---

## 第 4 步：接入 CI（GitHub Actions / GitLab CI）

**GitHub Actions**：把 `ci/github-actions` 作为 composite action 引用（参考 `ci/github-actions/example-pr-gate.yml`）。要点：

- `actions/checkout@v4` 用 `fetch-depth: 0`，`git fetch origin <base>`，`git diff origin/<base>...HEAD > pr.diff`。
- 调用 composite action 传 `patch: pr.diff`、`policy: patchgate.yml`、`base: origin/<base>`。
- 若测试是 Java/Maven，**固定 JDK 版本**（如 `actions/setup-java@v4` + Temurin 17），避免 runner 默认 JDK 破坏 Lombok 注解处理。
- action 是 fail-closed：报告缺失/损坏/门禁异常一律按失败处理，并上传 artifact、发 PR 评论与 commit status。

**GitLab CI**：`include: ci/gitlab-ci/patchgate.yml`，按模板填 `patchgate.yml` 路径与变量。

---

## 第 5 步：看报告 / 台账 / 持续观测

```bash
# 查看台账
node bin/patchgate ledger list out/ledger.jsonl
node bin/patchgate ledger verify out/ledger.jsonl
PATCHGATE_LEDGER_KEY=<key> node bin/patchgate ledger verify out/ledger.jsonl --require-signatures

# Ed25519 非对称签名（推荐用于跨组织/多方验签；私钥仅签名方持有）
node bin/patchgate ledger keygen --out ./pg-keys
PATCHGATE_LEDGER_PRIVKEY=./pg-keys/patchgate-ed25519.key node bin/patchgate run --patch fix.diff --policy patchgate.yml --ledger out/ledger.jsonl
node bin/patchgate ledger verify out/ledger.jsonl --public-key ./pg-keys/patchgate-ed25519.pub --require-signatures

# 提准度量
node bin/patchgate ledger stats out/ledger.jsonl

# 多日 MR 观测报告（按日趋势 / 拦截率 / 误报率 / MR 明细）
node bin/patchgate ledger observe out/ledger.jsonl --out out/mr-observe.md
```

- 多日运行后，`ledger stats` 的 `first_pass_rate`、`r2_uplift`、`cheat_interceptions`、`top_failure_modes` 可作为误报治理与提准的输入。
- 真实 MR 采集时用 `--mr <PR/MR 号>`（或 `PATCHGATE_MR_ID`）标识，并把每次运行追加到同一份共享台账；用 `ledger label --run-id <id> --false-positive|--true-positive` 做人工误报标注，完整流程见 `docs/MR-台账观测流程.md`。
- 误报治理：用 `policy.suppressions[]` 显式抑制（带 reason/expires），或在外部扫描器权威时把内置 `galamoth-scan` 设为 `mode: advisory`。

---

## 可选：接入 AI 修复闭环

```bash
# 1) 修复前给 AI 看脱敏证据简报
node bin/patchgate brief --repo <目标仓库> --policy patchgate.yml \
  --targets "sqli-concat@UserDao.java" --out out/brief.md

# 2) 有界重试闭环（把 {{prompt_file}} 喂给任意 AI 修复命令）
node bin/patchgate loop --repo <目标仓库> --policy patchgate.yml \
  --targets "sqli-concat@UserDao.java" --max-rounds 3 \
  --fix-cmd 'opencode run "$(cat {{prompt_file}})"' \
  --ledger out/ledger.jsonl --out-dir out/loop

# 3) 失败诊断
node bin/patchgate diagnose out/report.json

# 4) 多模型交叉验证（≥2 个 fixer + 可选独立 verifier，降低同模型自证偏差）
node scripts/cross.js --init my-cross.yml        # 复制 spec 模板，填入真实模型 runner
npm run cross -- --spec my-cross.yml --mr PR-123 --strict
```

`cross` 的所有候选补丁都经同一确定性门禁判定；独立 verifier 只可否决、不可翻绿，缺失/超时 fail-closed。spec 格式与 `policy.models` 交叉约束见 `docs/多模型交叉验证.md`。

---

## 常见坑

1. **忘记固定 JDK**：Java 项目在 runner 上用默认 JDK 可能导致 Lombok 注解处理失效 → 测试失败。按项目实际版本固定。
2. **`forbidden_paths` 写太宽**：如 `**/*.lock` 会误伤 `rules/_meta/rules.lock`；用具体锁文件名。
3. **`tests.cmd` 带了 `-am`**：会被策略拒绝（`forbidden_test_cmd_flags`）。
4. **diff 模式被当「已修好」**：diff 只保证没引入新债，不证明缺陷已修；需要「修没修好」请用 resolve 模式 + 目标 finding。
5. **测试命令覆盖面太窄**：固定 scoped 命令只跑少数类，通过≠全量回归通过；启用 `tests.selection` 按变更模块动态选测（mapping/auto），未覆盖文件会 fail-closed。

更多细节见 `README.md`、`docs/PRD-PatchGate-AI改码独立验收门.md`。
