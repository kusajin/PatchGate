# CFD 自动审计+修复闭环 —— 需求总汇 / 真相 / 流程 / 踩坑 / 现状 / 下一步

> 生成日期：2026-12-28（按 galamoth v0.2.26 源码逐条核对修订）
> 适用仓库：`<CFD 仓库>`（Spring Cloud 多模块：cfd-common/* + cfd-services/* 约 20 个微服务）
> 工具链：galamoth（`<galamoth 源码目录>`，node 跑）+ OpenCode（AI 审计/修复）+ 本包 runner（`cfd-ai-fix.ps1`）
> 目标模块示例：`cfd-services/payment-service`
> 阅读约定：标注「历史记录」的是 CFD 仓此前的运行结果，未在本仓库复核；标注「源码核对」的是对 galamoth v0.2.26 / 当前 runner 源码的直接核对，可复现。

---

## 0. 一句话结论（先读这个）

**工具链组件本身可用**：agent 定义（`agents/*.md`）、黑名单（decisions）、PATH 自愈、galamoth 的 `bundle` / `verify` / `apply` 回滚都是现成的。

**旧稿的两个归因需要纠正：**
- **雷A 已证伪**：旧稿说"verify 复扫不认 `.galamoth/decisions.json` 的 105 条 false_positive，导致 144 条误报复活、阻断永远 149"。当前 `src/verify.js:74-80` 已加载 suppress + 基线 + decisions 并执行 `applyDecisions`；临时仓库实测：2 条 `secret-* LEAK` 标记 `false_positive` 后 `verify --no-test` → **PASS、阻断 0、exit 0**。**不要再去改 verify 的 decisions 逻辑**；若 CFD 仍见 149 阻断，按 §6 雷A 排查真实来源。
- **数字矛盾**：105 条决定最多覆盖 105 条 finding，不可能同时出现"144 条全部复活"与"scan 侧 blocking=0"；请以 CFD 仓实际 `decisions.json` 和 `verify-report.md` 复核。

**当前 runner（`cfd-ai-fix.ps1`）还有三个会直接卡住第 4、5 轮的结构性问题：**
1. **雷B（测试命令）**：每轮仍跑 `mvn -q -B -pl <module> -am test`（第 111/148 行，prompt 第 141 行也是 `-am test`），必撞 `cfd-common-web` 里 main 自带的红测试 `CacheGuardAspectTest`；旧稿写的"先 install、再 `-o -pl` 不带 `-am`"绕过**没有落进 runner**。
2. **雷C（主循环不闭合：提交/回滚缺失）**：
   - OpenCode 改完源码不提交，runner 直接调 `verify`（第 148 行）→ `verify` 的 G0 检查发现脏工作区 → **exit 26 DIRTY_WORKTREE，根本走不到双闸**（`src/g0.js:129-131`，`--trust-repo` 也不绕过脏树检查）；
   - `verify` 没有回滚逻辑，`--rollback` 只在 `src/apply.js:186-217` 生效；runner 把 `--rollback` 传给 `verify` 无效，失败时只打印提示（第 157-160 行），**不执行 `git reset`**；
   - 下一轮开头 `git add -A && git commit --allow-empty`（第 116-117 行）会把上一轮失败的改动固化进 checkpoint；成功路径若 OpenCode 改动未提交，末轮 verify/baseline 同样被 G0 26 拦死。
3. **`--ids` 未传且不能替代雷B**：runner 的 verify 调用没带 `--ids`（第 148 行）；`verify` 本身支持（`bin/galamoth:53-54`、`verify.js:94-106`），但判定优先级是 **测试环境不可用(2) > 测试失败(4) > 目标仍在/仍有阻断(1) > PASS(0)**，所以测试失败时 `--ids` 救不了。另：`--ids` 指向不存在/写错的目标也会判 RESOLVED（`verify.js:100-104`），必须从 bundle manifest 取，不能手写。

---

## 1. 你的原始需求（逐条，来自本轮对话）

| # | 需求原话/意图 | 落地方式（按当前实现核实） |
|---|---|---|
| R1 | 用 galamoth 扫 CFD，分诊出真问题、标出误报 | ✅（历史记录）：105 条 false_positive/ignore 写入 `backend\.galamoth\decisions.json`；scan 侧 blocking=0。⚠️ 105/144/149 三个数字对不上，见 §0 / §6 雷A |
| R2 | **直接让 OpenCode 审计并修复某个模块，一步搞定** | ⚠️ 组件都在（`fix --bundle` → OpenCode cfd-fixer 修 → `verify` 验收），但 runner 主循环当前不闭合（雷C），正式跑前需按 §6/§11 补齐 |
| R3 | **保证修复准确性**（不能改坏、不能假修） | ⚠️ 机制存在：`verify` 双闸（①目标 finding 复扫消失且无新 blocking ②`mvn test` 全绿）；回滚只在 `fix --apply` 内部成立（apply.js），**verify 本身不回滚，runner 循环也没回滚**；且 `verify` 不证明"修对了"（见 §12）；让 AI 改得准的具体做法见 §7；工具说没问题但项目实际有问题见 §8 |
| R4 | 修复过的、确认没问题的不要反复修 | ✅ agent prompt 写死：读 decisions.json 黑名单 + 上轮 verify PASS 的不重修（只约束 AI 提示，不是机器强制） |
| R5 | 只报/只修 5 类逻辑 bug：IDOR、余额竞态、支付回调(验签/金额重算/重放)、JWT alg 未校验、请求值拼 SQL | ✅ 写进 `agents/cfd-audit.md` / `agents/cfd-fixer.md` 与 runner 的 prompt |
| R6 | builtin 能自动修的让它修，修不了的才交给 AI | ✅ 分工：`fix --apply --engine=builtin` 只碰 密钥/多行SQL/日志注入（需 `*Test.java`）；⚠️ 注意 `bin/galamoth:388`：存在 decisions.json 时自动 `onlyDecided`，只修 `send_to_ai` 项 |
| R7 | 每修一处必须配 JUnit 测试，红→改→绿 | ✅ 写进 cfd-fixer 规则 |
| R8 | 先 DryRun 只读审、人眼核、再动手 | ✅ runner 支持 `-DryRun`（走 cfd-audit；agent frontmatter 对 write/edit/shell 全 deny） |
| R9 | 每轮 git checkpoint，改砸了能回退 | ⚠️ 每轮有 checkpoint（第 116-119 行）；但 `--rollback=soft|hard|none` 只在 apply.js 实现，verify 忽略该参数，runner 失败时**不执行 git reset**；失败改动会在下一轮被 commit 固化（雷C） |
| R10 | 全量最后一轮 mvn test + baseline 收紧 | ⚠️ runner 末轮有全量 verify + baseline（第 164-165 行），但成功路径若改动未提交，G0 以 DIRTY_WORKTREE(26) 拒绝，末轮 verify/baseline 都过不了（雷C） |

---

## 2. galamoth 原生能力（v0.2.26 源码核对）

| 能力 | 命令 | 状态 |
|---|---|---|
| 出修复包（只读，含接口/DTO 签名附录 + verifyCmd） | `fix --bundle --unit=class <repo>` | ✅ |
| 离线自动修（builtin：密钥/多行SQL/日志注入，需 `*Test.java`；有 decisions.json 时只修 `send_to_ai`） | `fix --apply --engine=builtin <repo>` | ✅（无候选 exit 25） |
| **复验双闸**（复扫目标消失 + 测试绿） | `verify --ids "..." --test-cmd "..." <repo>` | ✅ 但 **verify 只出裁决，不回滚** |
| verify 应用 decisions / 基线 / suppress | 自动（`verify.js:74-80`） | ✅（v0.2.26 临时仓库实测通过） |
| verify `--ids` | `verify --ids "ruleId@file,..."` | ✅ 已支持（`bin/galamoth:53-54`）；带 `--ids` 且目标消失 + 测试 PASS 时，其他阻断不再拦（`verify.js:136,139`） |
| verify 判定优先级 | — | 测试环境不可用(2) > 测试失败(4) > 目标仍在/仍有阻断(1) > PASS(0)（`verify.js:130-145`） |
| verify 假绿风险 | — | `--ids` 写错/目标不存在 → hits 为空 → 判 RESOLVED（`verify.js:100-104`，测试 vE 即此语义）；ids 必须取自 bundle manifest |
| 回滚语义 | `--rollback=soft|hard|none` | ✅ 仅 `fix --apply`（`apply.js:186-217`）：soft=`reset --soft` 保留改动在暂存区；hard=`reset --hard` 彻底还原；CI/`GALAMOTH_CI_ONLY_BLOCK=1` 默认 none。**verify 忽略此参数** |
| 处置/黑名单 | `dispose --id/--class --decision false_positive --reason .. --ttl ..` | ✅（历史：105 条已写） |
| 基线棘轮 | `baseline write/prune/tighten/show/check` | ✅ |
| 裸 `fix` / `diff` | — | ❌ 保留 exit 3 NOT_IMPLEMENTED（正常） |

**builtin 拒绝自动修（"不假修"，必须 AI/人）**：命令注入、CVE 依赖、**单行内联 SQL**、连接来源不明的 SQL（`src/fixer.js:90-92,137-139`）。
→ **你的 ClickHouse 单行 SQL、越权、竞态、JWT alg 全在这一类 = 正是 OpenCode 的活。**

退出码（CLI 帮助）：0=OK / 1=BLOCK / 2=ENV / 3=NOT_IMPLEMENTED / 4=FIX_ROLLED_BACK（verify 判定"应回滚"，不代表已回滚）/ 20=PARTIAL / 21=NOT_GIT / 22=RULES_CHANGED / 23=UNSAFE_REPO / 24=RULES_TAMPERED / 25=NO_FINDINGS / 26=DIRTY_WORKTREE / 27=NO_CONTAINER / 28=CONSENT_REQUIRED / 30=BASELINE_TAMPERED。

---

## 3. 组件清单（本包）

| 文件 | 作用 | 权限/备注 |
|---|---|---|
| `agents/cfd-audit.md` | **只读审计** agent。禁 skill/brainstorm/edit/write/bash。逐 Controller/Service/Mapper 读，每条给 file:line+原文+全链路。只报 5 类。追不出写 UNCONFIRMED，禁止编。结尾出表 + `High=N Medium=M Unconfirmed=K`，零真问题输出 `CLEAN` | frontmatter：`mode: primary` + `tools` 全 false + `permissions` deny |
| `agents/cfd-fixer.md` | **修复** agent。每修必配 JUnit，红→改→绿。不碰黑名单、不碰上轮已 PASS 项。改完必须能 `mvn test` 编译通过 | frontmatter：`mode: primary` + write/edit/bash allow（约束靠 prompt，非机器强制） |
| `cfd-ai-fix.ps1`（当前脚本，无版本号） | runner：STEP0 PATH 自愈 + agent 自检（**只检查 `cfd-audit.md` 存在，不检查 `cfd-fixer.md`**）→ 每轮[checkpoint → builtin 修 → bundle → OpenCode 修 → verify] → 失败仅打印（**不 reset**）→ 末轮全量 verify + baseline。⚠️ 每轮测试命令为 `mvn -q -B -pl $Target -am test`；verify 未传 `--ids`；OpenCode 改完未提交就调 verify（会被 G0 26 拒） | — |
| `docs/CFD-审计修复闭环_总汇与操作流程.md` | 本文档 | — |

部署位置：
- 两个 `.md` 源文件在 `<galamoth 源码目录>\agents\`，复制到 `<CFD 仓库>\backend\.opencode\agents\`
- `cfd-ai-fix.ps1` 在 `<galamoth 源码目录>\cfd-ai-fix.ps1`（也可复制到任意目录运行）

---

## 4. 完整流程图（端到端，按当前实现，标注断点）

```
┌─ 准备（一次性）────────────────────────────────────────────┐
│ ① git 工作区必须干净 (git status --short 空)              │
│ ② 两个 agent .md 放进 backend\.opencode\agents\           │
│    （opencode debug agents 必须列出 cfd-audit + cfd-fixer）│
│ ③ 设 JDK17 + Maven + node + opencode 在 PATH（runner 会自愈）│
│ ④ 选强模型（禁 *-flash-free：追数据流判断越权它最弱）       │
│ ⑤ 装上游依赖到 ~/.m2（绕 spotbugs 坏XML，见 §6 雷B）        │
└──────────────────────────────────────────────────────────┘
          │
          ▼
┌─ DryRun（只读，先做）──────────────────────────────────────┐
│ cfd-audit 读 72 文件 + decisions.json(105黑名单)           │
│ → 输出 severity|file:line|原文|链路|why-real|fix 表        │
│ → 人眼逐条核 10s/条（像核 JwtProperties 那样）剔幻觉       │
└──────────────────────────────────────────────────────────┘
          │ 确认 High 是真 bug
          ▼
┌─ 修复循环 Round 1..5（当前 runner 实现）────────────────────┐
│ a) git checkpoint "chkpt cfd-ai-fix round N"             │
│ b) galamoth fix --apply --engine=builtin                  │
│    ├ 内部：改码→提交候选→verify（干净树，能走双闸）        │
│    ├ 过 → amend 提交说明，树干净                           │
│    ├ 不过 + soft → reset --soft 保留改动在暂存区 → 树脏    │
│    │   → 本轮后续 fix --bundle / verify 全部被 G0 26 拦截  │
│    └ 有 decisions.json 时只修 send_to_ai 项；无候选 exit 25 │
│ c) galamoth fix --bundle --unit=class → 修复包             │
│ d) OpenCode cfd-fixer 修逻辑类bug + 配JUnit 红→绿          │
│    ⚠️ 改完未提交 → 树脏                                    │
│ e) galamoth verify --test-cmd "mvn -q -B -pl <module> -am test" │
│    ├ 先过 G0：树脏 → exit 26 DIRTY_WORKTREE，不出结论 ❌    │
│    ├ 树干净时才走双闸：目标消失+无新 blocking 且 测试绿     │
│    ├ 测试失败(4) / 环境不可用(2) 优先于目标仍在(1)         │
│    └ runner 未传 --ids；--rollback 被 verify 忽略          │
│    两是 → PASS，re-audit；若 CLEAN → break（改动未提交）    │
│    任一否 → 当前只打印提示，不做 reset；下轮会被 git add -A 固化 │
└──────────────────────────────────────────────────────────┘
          │
          ▼
┌─ 收尾（当前 runner）──────────────────────────────────────┐
│ 全量 verify --test-cmd "mvn -q -B clean test" → baseline  │
│ ⚠️ 若改动未 commit → G0 DIRTY_WORKTREE(26) 拦截，两项都过不了│
│ → git diff 人审 → push                                    │
└──────────────────────────────────────────────────────────┘
```

**闭环要点**：`verify` 要求干净工作区，所以"AI 改完 → 必须先把候选改动提交 → 再 verify → 过则保留/不过则回滚"是硬约束（`apply.js:183-184` 自己就是这么做的，runner 的 OpenCode 分支没做）。

---

## 5. 已确认的事实

### 5.1 历史运行记录（来自 CFD 仓，本仓库未复核）

| 事实 | 证据 |
|---|---|
| agent 曾报 `Agent not found: cfd-audit` | 根因：frontmatter `mode: plan` 非法 + V1 `tools/permission` 字段 → 改 `mode: primary`+`permissions` 数组后已解决（当前 `agents/cfd-audit.md` 已是该形态） |
| DryRun 真的跑起来了 | 输出 `> cfd-audit · deepseek-v4.1-flash-free` + Glob 72 java + 读了 6 Controller/PspSignatureVerifier/2 Mapper… |
| decisions 黑名单被读到 | `Grep "decision": "(false_positive…" · 105 matches` |
| 找错路径能自纠 | `HttpPspGateway.java failed` → `application/HttpPspGateway.java` ✅ |
| verify 报告 exit 4 / 149 阻断 / 测试 FAIL | `verify-report.md`：FIX_ROLLED_BACK，`mvn -q -B clean test exit=1`，扫描 2008 文件（注：该命令是末轮全量命令，不是每轮 `-pl -am test`） |
| 149 条几乎全是 `高熵字面量` 误报 | 报告证据列清一色"高熵字面量"；含你亲标误报的 `JwtProperties.java:16` |
| payment 自己的 5 条也全是 entropy 误报 | DisputeAppService:125/:150、PaymentAppService:488、LocalPaymentTokenVault:63、PaymentJobCommandConsumer:169 |
| **pre-existing 红测试** `CacheGuardAspectTest` | `-pl payment-service -am test` → `Tests run:72, Errors:1, tenantId is not bound`，在 **cfd-common-web**（payment 上游），`git status` 空=main 自带 |
| spotbugs exclude XML 坏 | `spotbugs-exclude.xml : 前言中不允许有内容`(BOM/垃圾字节) + 路径被拼成 `target\backend\src\checkstyle\...`（错） |
| PowerShell 切碎多点 -D | `-Dspotless.check.skip=true` → `Unknown lifecycle phase ".skip"` → **每个 -D 必须 `"..."` 引号包死** |

### 5.2 本次源码核对（galamoth v0.2.26 / runner 当前脚本，已确认）

| 事实 | 证据 |
|---|---|
| verify 复扫会应用 decisions/基线/suppress | `src/verify.js:74-80`；临时仓库实测 2 条 LEAK 标 false_positive 后 `verify --no-test` → PASS、阻断 0、exit 0 |
| verify 支持 `--ids` | `bin/galamoth:53-54`、`src/verify.js:94-106` |
| `--ids` 指向不存在目标也会 RESOLVED | `src/verify.js:100-104`；`test/run.js:141` vE 用例即此语义 |
| 带 `--ids` 且目标消失 + 测试 PASS → 忽略其他阻断 | `src/verify.js:136,139` |
| verify 判定优先级：ENV(2) > 测试 FAIL(4) > 目标仍在/阻断(1) > PASS(0) | `src/verify.js:130-145`；因此 `--ids` 不能绕过雷B |
| verify 不回滚；回滚只在 apply.js | `bin/galamoth:291-299` 不转发 `--rollback`；`src/apply.js:186-217` |
| apply.js soft 回滚保留改动在暂存区 | `src/apply.js:200` `git reset --soft pre` → 树脏 → 后续 galamoth 调用被 G0 26 拦 |
| G0 要求干净工作区，`--trust-repo` 不绕过脏树 | `src/g0.js:107-135`（trustRepo 只跳过 23 类 hooks/filter/build-plugin 检查） |
| G0 的 `.galamoth/`、`reports/` 豁免相对 **git 根** | `src/g0.js:110` 在 `git rev-parse --show-toplevel` 下跑 `git status --porcelain`，`src/g0.js:117` 只匹配 `^\.galamoth(\/|$)` / `^reports(\/|$)`；若 git 根是 CFD、从 `backend` 子目录跑，则 `backend/.galamoth/*` 不在豁免内（需确认其已 gitignore/已提交，否则 verify 报告/台账会把树弄脏 → 26） |
| runner 当前每轮测试命令仍含 `-am` | `cfd-ai-fix.ps1:111`、`148`、prompt `141` |
| runner 的 verify 调用未传 `--ids` | `cfd-ai-fix.ps1:148` |
| runner 失败时不 reset | `cfd-ai-fix.ps1:157-160` 仅 `Write-Host` |
| OpenCode 改完未提交就调 verify → G0 26 | `cfd-ai-fix.ps1:145-148` 之间无 commit；`src/g0.js:129-131` |
| 成功路径改动未提交 → 末轮 verify/baseline G0 26 | `cfd-ai-fix.ps1:116-117` 只在轮首提交；第 164-165 行直接全量 verify/baseline |
| runner 只检查 cfd-audit.md 存在 | `cfd-ai-fix.ps1:73-75`（未检查 cfd-fixer.md） |
| `RunGalamoth` 的 `$LASTEXITCODE` 可正常取到 node 退出码 | PowerShell 实测（函数内管道后仍保留） |
| 版本号 | `package.json` / README 顶部均为 **v0.2.26**（旧稿写 v0.2.25 已过期） |

---

## 6. 必须处理的问题（拆雷）

### 雷A（旧结论已证伪，改为复核项）：149 阻断的真实来源
**旧稿结论**："verify 复扫不认 `.galamoth/decisions.json` 的 105 条 false_positive → 144 条误报复活 → 阻断项永远 149"。
**核对结果**：当前 `src/verify.js:74-80` 已加载并应用 decisions；实测（临时仓库：2 条 LEAK → `dispose --class LEAK --decision false_positive` → `verify --no-test`）输出 `PASS / 当前阻断项数 0 / exit 0`。因此：
- **A-2（给 verify 复扫加误报过滤）已经实现，不需要再改 `src/verify.js`。**
- **A-1（runner 给 verify 传 `--ids`）仍值得做**，只需改 runner；它让 verify 只对本次 bundle 的目标负责（其他阻断不再拦），但**解决不了测试 FAIL（exit 4/2 优先）**，且 ids 必须从 bundle manifest 取（写错会假绿）。
- 若 CFD 仓 149 阻断仍复现，按顺序排查：
  1. `verify` 的 `repoRoot` 是否是 `backend`（decisions 在 `backend\.galamoth\decisions.json`；若在 CFD 根跑 verify 则读不到）；
  2. `decisions.json` 是否合法 JSON、`entries` 是否为数组、决定是否为 `false_positive/ignore/accept_risk` 且未过期；
  3. 条目 key 是否与当前扫描一致：key 形如 `ruleId@file` 或 `ruleId@file#n`（`#n` 是同文件同规则出现序号，**不是行号**）；相对 `repoRoot` 的路径变化、或同文件同规则命中数量变化，才会导致不匹配；
  4. 旧报告是否由旧版本 galamoth 或别的目录生成（当前已是 v0.2.26，已带 decisions 逻辑）；
  5. 核对数字：105 条决定最多覆盖 105 条 finding，不可能"144 条复活"且"blocking=0"同时成立。

### 雷B：红测试 CacheGuardAspectTest 堵死 `-am` / 全量
**先证明 payment 自己干不干净（关键命令）：**
```powershell
cd <CFD 仓库>\backend
# B-1 装上游（跳测试 + 跳 spotbugs 坏XML）
mvn -B -pl cfd-services/payment-service -am install "-DskipTests" "-Dspotbugs.skip=true" 2>&1 |
  Select-String "BUILD SUCCESS|BUILD FAILURE|ERROR]" | Select-Object -Last 5
"install EXIT=$LASTEXITCODE"
# B-2 只测 payment 自己（不带 -am → 绕开 cfd-common-web 红测试）
mvn -B -pl cfd-services/payment-service test `
  "-Dtest=!*IntegrationTest,!*IT,!*ContainerTest" "-DfailIfNoTests=false" 2>&1 |
  Select-String "Tests run:|BUILD SUCCESS|BUILD FAILURE|ERROR]" | Select-Object -Last 15
"test EXIT=$LASTEXITCODE"
# B-3 payment 有没有单元测试
(Get-ChildItem cfd-services\payment-service\src\test -Recurse -Filter *Test.java -EA SilentlyContinue|Measure-Object).Count
```
**读法**：`Tests run:N Failures:0 Errors:0`+EXIT=0 → payment 干净，可当基线；有 Failures/Errors → 记下=红基线；0 个测试文件 → 需先补测试基础设施。

**现状**：runner 仍用 `-am test`（第 111/148 行）且 prompt 也要求 `-am test`（第 141 行），上面的绕过**未落地**；且 `fix --apply --engine=builtin` 内部的 verify 用的也是 runner 传入的 `--test-cmd`（即 `-am test`），所以 builtin 路径同样会被雷B打回。落地时只改 runner 参数/prompt（不改 galamoth 源码）：
- 每轮前先做 B-1 的 install（结果存 `~/.m2`）；
- `modTest` 改为离线、不带 `-am`、排除集成测试的 `mvn -q -B -o -pl <module> test "-Dtest=!*IntegrationTest,!*IT,!*ContainerTest" "-DfailIfNoTests=false"`（若本地仓库缺依赖/插件，去掉 `-o` 先联网装一次）；
- prompt 里的验证命令同步替换；`-D` 参数保持双引号包死。

**CacheGuardAspectTest 本身 = 本次"检查并修复"该收下的第一个真 bug**（二选一：测试没 bind tenantId / aspect 匿名上下文逻辑错）。修好它，`-am` 全链路才通。

### 雷C（新增）：runner 的提交/回滚闭环缺失（主循环不闭合）
**现状**（`cfd-ai-fix.ps1`，按执行顺序）：
1. **改完不提交就 verify**：OpenCode 在步骤 d 改源码，步骤 e（第 148 行）直接 `galamoth verify`；verify 的 G0 先查 `git status --porcelain`（`.galamoth/`、`reports/` 除外），源码改动算脏 → **exit 26 DIRTY_WORKTREE，不出验收结论**。`--trust-repo` 只跳过 23 类不安全仓库检查，不跳过脏树。
2. **verify 不回滚、runner 也不回滚**：第 148 行把 `--rollback` 传给 verify 无效（`cmdVerify` 不读它）；第 157-160 行失败时只 `Write-Host` 提示，没有 `git reset`。
3. **失败改动被固化**：第 116-117 行下一轮开头 `git add -A && git commit --allow-empty` 会把上一轮失败改动提交进新 checkpoint，之后无法靠 checkpoint 回退。
4. **builtin 的 soft 回滚留下脏树**：apply.js 内部 verify 失败且 `--rollback=soft` 时执行 `git reset --soft pre`，改动保留在暂存区 → 同轮后续 `fix --bundle` / `verify` 全部被 G0 26 拦（`-Rollback hard` 才会还原干净）。
5. **成功路径不提交**：PASS 且 re-audit CLEAN 时直接 break，OpenCode 改动未提交 → 第 164 行末轮 verify、第 165 行 baseline 都被 G0 26 拒绝。

**建议**（只改 runner 流程，不改 galamoth 源码）：
- 每轮 OpenCode 改完后先做候选提交：`git add -A && git commit -m "candidate round N"`，再调 `verify`（与 `apply.js:183-184` 一致）；verify 通过则保留（可 amend 说明），不通过则按 `$Rollback` 真正执行 `git reset --hard $chkpt`（或 soft 后明确保留但不进下一轮 commit）；**保证每次调用 galamoth 前工作区干净**。
- builtin 步骤若返回非 0 且树脏（soft 保留），先按策略清理（`git reset --hard $chkpt` 或 `git restore --staged --worktree .`）再继续。
- 循环结束后、末轮全量 verify / baseline 之前，把已通过的改动 commit 掉。
- verify 调用加 `--ids`（从 `.galamoth/bundles/manifest.json` 本次 bundle 的 finding 取），去掉无效的 `--rollback`。
- 正式循环前先手动走一遍"改一个文件 → commit → verify"验证链路，确认 G0 不再拦。
- **子目录跑 galamoth 的脏树陷阱**：G0 的 `.galamoth/`、`reports/` 豁免只按 git 根路径匹配（`src/g0.js:110,117`）。若 git 根是 `CFD`、galamoth 从 `backend` 跑，则 `backend/.galamoth/verify-report.md`、`first-use.json`、`apply-report.md` 等都可能被算作脏文件。落地前先确认 `backend/.galamoth/` 已在 `.gitignore` 中或已提交且不再变动；否则每次 verify 写完报告，下一次 galamoth 调用就会被 G0 26 拦。

---

## 7. 如何让 AI 修改代码并提高准确性（AI 修改操作规范）

> 结论：**不能让 AI"自己保证准确"**，只能靠"输入约束 + 最小改动规则 + 机器闸 + 人审"四层防线。以下规则与 `agents/cfd-fixer.md`、runner prompt 一致，可直接照做。

### 7.1 四层防线（缺一层都不算闭环）

| 层 | 做什么 | 防什么 |
|---|---|---|
| 输入层 | 选强模型；先 DryRun 只读审；给 bundle/AGENTS.md/decisions 黑名单/上轮失败报告；目标路径写绝对路径 | 防幻觉、防重复修黑名单项、防在错误文件上改 |
| 修改层 | 最小 diff；一条 finding 一个修复；先红测试后改实现；不重构、不改签名、不动无关文件 | 防改坏、防"顺手优化"引入回归、防假修 |
| 验收层 | 候选提交（干净树）→ `verify` 双闸（目标消失 + 测试绿）→ 过则保留/不过则回滚 | 防"AI 说修好了"、防测试没跑、防漏修 |
| 人审层 | 每轮 `git diff` + `verify-report.md` + 失败测试名；重点查测试/pom/异常处理/安全语义 | 防 AI 改测试、吞异常、放宽断言等假绿 |

### 7.2 输入层：给 AI 什么，它才不容易错

- **模型**：必须显式传 `-Model <强模型>`（sonnet/opus/gpt-4/5 级）；`*-flash-free` 追跨文件数据流能力弱，禁止用于判断 IDOR/竞态。
- **先 DryRun 再修**：`-DryRun` 只读审计，人眼按 file:line 逐条核（10s/条）剔幻觉；确认 High 是真 bug 再进修复循环。
- **给足上下文**：bundle（`.galamoth/bundles/*.md` + `AGENTS.md`，含接口/DTO 签名与 verifyCmd）、decisions 黑名单的两个绝对路径（`backend\.galamoth\decisions.json` 与 `CFD\.galamoth\decisions.json`）、目标模块绝对路径、上轮失败报告（`verify-report.md` 摘要 + 失败测试名）。
- **行号会漂移**：同一轮改多处时，后一处修复前必须**重读当前文件**再定位，禁止拿旧行号直接改；`verify --ids` 按 `ruleId@file` 匹配、忽略行号，但 AI 改码不能忽略。
- **明确任务边界**：`Fix ONLY the module rooted at <绝对路径>`；只修本次 bundle 的目标；不改公共 API/接口签名；跨模块调用链追不到就写 `UNCONFIRMED` 并跳过，**禁止编造链路**。

### 7.3 修改层：可直接贴用的 cfd-fixer prompt 硬规则

```text
You are cfd-fixer. Fix ONLY the real bugs in this module: <绝对路径>
Blacklist (never edit; re-check only with concrete external-trigger proof):
  <CFD 仓库>\backend\.galamoth\decisions.json
  <CFD 仓库>\.galamoth\decisions.json
Previous round result (do NOT repeat a fix that already failed verify):
  <上轮 verify 摘要 / 失败测试名 / 失败原因>

HARD RULES (breaking any one invalidates the round):
1. Only these 5 classes: IDOR / balance race / payment callback (verify signature +
   recompute amount from DB + replay guard) / JWT alg not validated / request value
   concatenated into SQL.
2. Before changing anything, read the REAL current file and paste: file:line + the
   exact source line + full chain (Controller -> Service -> Mapper/SQL), each hop as
   file:line. No chain = UNCONFIRMED = SKIP. NEVER invent file/line/chain.
3. One bug per fix; minimal diff. No refactor, no renaming, no reformatting, no
   unrelated edits, no public API/signature change, no new runtime dependencies.
4. Every fix ships with a JUnit test under src/test: the test MUST fail on the
   vulnerable code (RED) and pass after the fix (GREEN). Assert real behavior (not
   just "no exception"); do not mock away the vulnerable path; use existing test
   style (JUnit/Mockito) already in the module.
5. NEVER @Disabled, delete, skip or weaken an existing test to make it green.
   Do NOT edit pom.xml except adding a test-scoped dependency (list it separately).
6. Do NOT touch file:line marked false_positive/ignore/accept_risk in decisions.json.
   Do NOT redo a bug that was already fixed+verified in a previous round.
7. After editing, run the module test command and paste its summary:
   mvn -q -B -o -pl <module> test "-Dtest=!*IntegrationTest,!*IT,!*ContainerTest" "-DfailIfNoTests=false"
8. Write .galamoth/opencode-fix-report.md: table of
   file:line | bug | chain | fix | test (RED->GREEN evidence) | result, plus
   UNCONFIRMED list and anything you could not verify. If unsure, STOP and write
   UNCONFIRMED instead of guessing.
```

要点说明：
- **先红后绿**是防"假修"的核心：没有失败测试的修复不算修复；测试必须能证明旧代码确实有该 bug（IDOR 越权返回数据、并发扣款超扣、伪造签名/篡改金额/重放被接受、alg=none 令牌被接受、拼接 SQL 可注入）。
- **最小 diff** 降低回归面；禁止顺手重构/改格式，便于人审逐行核对。
- **禁止动测试/pom** 防"改测试凑绿"；prompt 只是约束，最终靠 §7.5 人审兜底。
- **UNCONFIRMED 机制** 允许 AI 说"不知道"，比编一条假漏洞更安全。

### 7.4 验收层：机器闸怎么卡住"假修"

1. **先提交候选**（`git add -A && git commit`）再 `verify`——否则 G0 26 直接拒绝（雷C）。
2. `verify --ids "<从 bundle manifest 取的目标>" --test-cmd "<正确测试命令>"`：
   - 目标必须来自本次 bundle manifest，**不要手写**（写错/不存在的目标会判 RESOLVED 假绿，`verify.js:100-104`）；
   - 测试命令不能带 `-am`（雷B），且要排除集成测试；
   - 判定优先级：环境不可用(2) > 测试失败(4) > 目标仍在/仍有阻断(1) > PASS(0)；失败即回滚，不保留"修了一半"。
3. **失败反馈进下一轮**：把 `verify-report.md` 的结论、仍阻断的 finding、失败测试名/错误摘要贴进 `PREVIOUS ROUND RESULT`，并明确写"不要重复同一修法"。
4. **收敛条件**：verify PASS 后跑 `cfd-audit` 只读复审；输出 `CLEAN` 才 break；否则把剩余 High/Medium 带入下一轮（每轮只推进一个 bundle，避免一次改太多无法归因）。
5. **连续 2 轮同一目标失败 → 停**，人工介入；不要盲目跑满 5 轮。

### 7.5 人审层：每轮 `git diff` 必查清单（防 AI 假绿/改坏）

- [ ] 只改了目标模块内与 finding 相关的文件；没有无关重构/格式化/改名。
- [ ] 没有改/删/弱化测试；没有新增 `@Disabled`/`@Ignore`/`skip`；断言真的验证漏洞行为（越权、超扣、伪造回调、alg=none、注入）。
- [ ] 没有改 `pom.xml`（除已单独列出的 test-scoped 依赖）；没有新增运行时依赖。
- [ ] 没有用 `try/catch` 吞异常、返回 null/空集合、放宽校验、注释掉校验来"让测试过"。
- [ ] 安全语义正确：IDOR 过滤条件来自认证上下文（不是请求参数）；余额用原子 `update ... where balance >= ?`；回调验签 + 从 DB 重算金额 + 幂等/重放保护；JWT 显式校验 alg 白名单；SQL 用参数绑定且绑定顺序正确。
- [ ] 没有碰 `decisions.json` 黑名单项；没有改与本次无关的旧代码。
- [ ] `verify-report.md` 结论是 PASS（不是仅 `--no-test`/SKIPPED），测试命令是不带 `-am` 的单模块单测。
- [ ] 失败轮次确认已回滚（`git status` 干净、`git log` 没有把失败改动带进下一轮）。

### 7.6 准确性边界（必须诚实）

- `verify` 只证明"目标 finding 在当前扫描里消失 + 测试通过"，**不证明"修对了"**；残留 finding 可能仍在（recall≈60–90%）。
- AI 自述（"已修复/测试通过"）不可信，只认 `verify-report.md` 与真实 `git diff`。
- prompt 规则没有机器强制力（cfd-fixer 的 write/edit/bash 是 allow），所以人审不是可选项，是最后一道闸。
- 对"AI 改代码提高准确性"最有效的三件事：**强模型 + 先红后绿的单测 + 独立 verify 双闸**；其余都是辅助。

---

## 8. 工具说没问题但实际项目有问题怎么办（漏报 / 假绿处置）

> 结论：**"工具没报"不等于"项目没问题"**。galamoth 的 recall≈60–90%，cfd-audit 只覆盖 5 类逻辑 bug，`verify` 只证明"目标 finding 消失 + 指定测试通过"。发现工具漏报或假绿时，按下面流程处理，不能靠改黑名单/跳过测试把结论"做绿"。

### 8.1 先分清"没问题"是哪一级结论

| 工具结论 | 实际含义 | 还要看什么 |
|---|---|---|
| `scan` exit 0 / `blocking=0` | 当前没有 blocking finding | `verdict` 是否为 PASS；`coverage` 是否 `HEURISTIC/DEGRADED`（启发式，不是全量）；`counts` 里的 `LEAK/NO_RED_BASELINE/...`；`baseline` 是否把老债算 legacy；`decisions.json` 是否已有 false_positive/ignore/accept_risk |
| `cfd-audit` 输出 `CLEAN` | 该模型在该 prompt/上下文下没发现 5 类问题 | 模型是否强模型；是否 DryRun 被截断；文件是否真读完；结论受 recall 限制，不是安全证明 |
| `verify` PASS (exit 0) | `--ids` 目标不再阻断 + `--test-cmd` exit 0 | `--ids` 是否取自本次 bundle manifest；测试是否真跑了目标用例（不是 SKIPPED/NO_CMD）；测试是否被排除/跳过/弱化；其他 finding、集成测试、回归是否仍存在 |
| `baseline` legacy 不阻断 | 老债被棘轮记为 legacy，不挡 PR | `baseline --show` 看 legacy 数；legacy 仍是真问题，只是不阻断 |
| `dispose` 标 false_positive/ignore | 人工/台账豁免，不再阻断 | 是否误标；ignore 是否过期；suppress.json 是否有条目 |

**一句话**：`exit 0`、`CLEAN`、`blocking=0` 都只代表"工具在其覆盖范围内没拦"，不代表"项目安全/正确"。

### 8.2 处置 SOP（确认项目确有真实问题后）

1. **先固定证据（红）**：给出 `file:line` + 原文 + 全链路（Controller→Service→Mapper/SQL）+ 最小复现（能失败的 JUnit 或可重复请求/日志）。先写一个**在现有代码上会失败的测试**，证明问题真实存在，也作为后续回归测试。
2. **排查是否被工具"藏起来"**：
   - **decisions 误标**：看 `backend\.galamoth\decisions.json` 是否把该项标成 `false_positive/ignore/accept_risk`。若是误标，用 `galamoth dispose --id "<key>" --decision manual_fix --reason "误标：<证据>" <repo>` 覆盖（同 key 覆盖；高危项需 `--reason`），让该项重新进入处置/阻断；
   - **suppress 豁免**：看 `.galamoth/suppress.json` 是否有 `ruleId@file` 条目/是否过期；`ignore` 命令只追加条目，撤销需人工删对应 entry 并提交；
   - **baseline legacy 掩盖**：`galamoth baseline --show <repo>` 看 legacy/new 分桶；真实问题不能靠 legacy 放行——修复后跑 `baseline --prune` 收紧；确需立即阻断可用 `baseline --tighten <n>`（单独 PR，谨慎）；
   - **扫描范围**：`scan` 只扫 `git ls-files`（未跟踪文件不扫）；检查是否被规则 `exclude_glob` 排除、在测试目录/二进制/符号链接被跳过、是否用了 `--no-enhance` / `GALAMOTH_NO_ENHANCE=1`；用 `scan --json` 看 `stats`/`coverage` 确认；
   - **开关改变结论**：是否用了 `--trust-repo`、`--no-enhance` 等临时开关；换回默认再扫一次。
3. **判断是否在工具能力边界内**：
   - **在 5 类内但漏报**：换强模型、只针对该文件/模块重跑 DryRun（给足上下文与 decisions 黑名单）；仍漏 → 人工修复 + 补红→绿测试，并把案例记入漏报台账；若属规则/启发式缺口，提规则改进 issue（改 `rules/` 必须同步 `rules/_meta/rules.lock`，否则 G0 24；本包不改源码）；
   - **不在 5 类内**（SSRF、其他形态越权、业务逻辑、配置、加密误用、供应链等）：明确超出 cfd-audit/cfd-fixer 范围，走人工审计或补其他 SAST/依赖扫描工具，**不要把 CLEAN 当全量安全结论**；
   - **非逻辑 bug**（编译/运行/环境/集成测试失败）：走正常单测/集成测试/人工复现，工具不替代。
4. **若 `verify` PASS 但实际没修好（假绿）**：
   - 核对 `--ids` 是否来自本次 bundle manifest（手写/写错的目标会判 RESOLVED，`verify.js:100-104`）；
   - 核对测试命令是否真的跑了目标用例：不是 `SKIPPED/NO_CMD`；新写的测试没被 `-Dtest=!...` 排除；测试没被 `@Disabled`/删改/弱化断言；测试确实在旧代码上会红（否则是假测试）；
   - 核对修复是否只做表面：吞异常、返回空/null、放宽校验、注释校验、只改测试不改实现；
   - 处理：把候选提交回滚（`git reset --hard <候选前提交>`），重新修；补一个能复现真实问题的红测试再走 verify；人审按 §7.5 清单过一遍；补跑集成/契约测试确认。
5. **修复与防复发**：
   - 真问题修复必须带回归测试（红→绿）→ 候选提交 → `verify`（正确 ids + 不带 `-am` 的测试命令）→ 人审 diff → 全量/集成测试；
   - decisions 里误标的项改回 `manual_fix`/`send_to_ai`，不要留 `false_positive`；
   - 记**漏报台账**：`file:line`、类别、为什么漏（规则/模型/豁免/基线/范围/测试弱）、处理结果、是否补规则/测试/prompt；
   - 定期用强模型做全量 DryRun，并用外部 SAST/人工抽查交叉验证，尤其对支付/资金/鉴权链路。

### 8.3 红线

- **不得为了让 scan 变绿把真问题标 `false_positive/ignore/accept_risk`，或用 `--no-test` 跳过验收**；decisions 有 actor/at/reason 留痕，滥用会污染整个台账。
- **不得把 `exit 0` / `blocking=0` / `CLEAN` 当"项目没问题"的证明**；对外表述必须带覆盖范围与局限（recall≈60–90%、仅 5 类、verify 只证明目标消失+测试绿）。
- **发现漏报不要只改代码不留痕**；漏报案例要进台账，作为规则/prompt/测试的改进输入。
- 撤销/修改 decisions 或 baseline 属于高影响操作：改前确认证据，改后提交并留 reason；`baseline --tighten` 走专门清理 PR，不要混在功能改动里。

---

## 9. 完整命令手册（复制即用，全部已加引号防切碎）

```powershell
$env:CI="1"; $env:GALAMOTH_ACCEPT_TERMS="1"
$G="<galamoth 源码目录>\bin\galamoth"; $be="<CFD 仓库>\backend"
$pkg="<galamoth 源码目录>"; $Model="<强模型id>"
chcp 65001 | Out-Null; [Console]::OutputEncoding=[Text.Encoding]::UTF8

# ── 部署 agent ──
$dst="$be\.opencode\agents"; New-Item -ItemType Directory -Force $dst|Out-Null
Copy-Item "$pkg\agents\cfd-audit.md" $dst -Force; Copy-Item "$pkg\agents\cfd-fixer.md" $dst -Force
opencode debug agents | Select-String "cfd-audit|cfd-fixer|skip|error"   # 必须列出两个，无 skipped

# ── 选强模型 ──
opencode models | Select-String "claude|sonnet|opus|gpt-4|gpt-5|qwen"

# ── DryRun 只读审 ──
powershell -ExecutionPolicy Bypass -File "$pkg\cfd-ai-fix.ps1" -Target "cfd-services/payment-service" -DryRun -Model "$Model"
# 去ANSI看报告：
$c=Get-Content "$env:TEMP\opencode_dryrun.md" -Raw; $c -replace '\x1b\[[0-9;]*m',''|Out-File "$env:TEMP\dry_clean.md" -Encoding UTF8; notepad "$env:TEMP\dry_clean.md"

# ── 正式修（审+builtin+OpenCode+verify双闸）──
# ⚠️ 当前 runner 尚未传 --ids、未落地雷B绕过、OpenCode 改完不提交导致 verify G0 26、失败不自动回滚（见 §6 雷B/雷C）
#    未按 §11 改好 runner 前，建议只做 DryRun 与单步手动验证，不要直接跑多轮循环
powershell -ExecutionPolicy Bypass -File "$pkg\cfd-ai-fix.ps1" -Target "cfd-services/payment-service" -MaxRounds 5 -Model "$Model" -Rollback soft

# ── 事后验收 ──
cd <CFD 仓库>
git diff --stat; git diff backend/cfd-services/payment-service   # 逐行人审 AI 改动
$c=Get-Content "$be\.galamoth\verify-report.md" -Raw; $c -replace '\x1b\[[0-9;]*m',''|Out-File "$env:TEMP\vc.txt" -Encoding UTF8; notepad "$env:TEMP\vc.txt"
```

**单步手动闭环（runner 未补齐雷C时的替代做法，逐轮人工把关）**：
```powershell
cd <CFD 仓库>
$start = git rev-parse HEAD                       # 记回滚点
# 1) 让 OpenCode 修完后，人工检查 diff
git status --short; git diff backend/cfd-services/payment-service
# 2) 候选提交（verify 要求干净树）
git add -A; git commit -m "candidate: payment round 1"
# 3) 双闸验收（测试命令按 §6 雷B 的 B-2，不带 -am）
node $G verify --test-cmd "mvn -q -B -pl cfd-services/payment-service test `"-Dtest=!*IntegrationTest,!*IT,!*ContainerTest`" `"-DfailIfNoTests=false`"" --accept-terms "$be"
# 4) 过则保留；不过则回滚到回滚点（按需 hard/soft）
# git reset --hard $start
```

**准确性保证（回答"能确保对吧"）**：`verify` 两道机器闸（目标项消失 + 测试绿）存在；`fix --apply` 内部对候选提交有回滚（apply.js）。**但当前 runner 循环既不提交候选、也不在失败时 reset**（雷C），所以不能声称"不会拿到改坏还留着的版本"。在 runner 补齐前：要么只用上面的单步手动闭环，要么按 §11 改好 runner 再跑。

---

## 10. 当前状态看板

| 环节 | 状态 |
|---|---|
| R1 扫描分诊 + 105 误报黑名单 | ✅（历史记录；105/144/149 数字待核） |
| agent 加载（Agent not found） | ✅ 已修（frontmatter 现为 mode: primary + permissions 数组） |
| decisions 路径（根→backend 根自纠） | ✅（历史） |
| PATH 自愈（node/opencode/mvn/java） | ✅（runner STEP0 有） |
| PowerShell 多点 -D 切碎 | ✅ 加引号绕过（脚本当前命令未含 -D；以后加 -D 必须引号包死） |
| SpotBugs 坏 XML（BOM+错路径） | 🔧 绕过命令写在 §6 雷B；runner 的 install 尚未包含 `-Dspotbugs.skip=true` |
| `-am` 连带 CacheGuardAspectTest 红测试 | 🔧 绕过写在 §6 雷B；**runner 仍未落地**（第 111/141/148 行仍是 `-am test`） |
| **雷A：verify 不认 decisions → 149 阻断** | ❌ 已证伪（v0.2.26 verify 已应用 decisions，实测 PASS/阻断 0）；149 来源待复核 |
| **雷B：CacheGuardAspectTest 红** | ⏳ 待修测试本体 / 待把绕过落进 runner |
| **雷C：OpenCode 改完不提交 → verify G0 26；失败不回滚；成功不提交** | ⏳ 新增，待改 runner（或按 §9 单步手动闭环） |
| 模型强度（一直用 deepseek-v4.1-flash-free） | ⚠️ 必须换 sonnet/opus/gpt-4 级 |
| AI 对 payment 5 类逻辑 bug 的真实修复 | ❓ 雷B/雷C 解决后才能第一次被验证 |

---

## 11. 下一步（严格顺序，别再盲跑第4轮）

1. **先复核 149 的真实来源**：在 CFD 仓确认 `backend\.galamoth\decisions.json` 存在且合法、key 与当前扫描匹配；在干净工作区跑一次 `node $G verify --no-test .`（cwd=`backend`，需 `$env:GALAMOTH_ACCEPT_TERMS="1"`）看阻断数是否归零；对照 `verify-report.md` 的生成时间/版本。**不要先改 verify.js。**
2. 跑 §6 雷B 的 B-1/B-2/B-3 → 拿到 payment 单模块 `Tests run:` 行 + 测试文件数。
3. 据 1、2 结果改 runner（只改 `cfd-ai-fix.ps1`，不动 galamoth 源码）：
   - 每轮先 `mvn -B -pl $Target -am install "-DskipTests" "-Dspotbugs.skip=true"`；
   - `modTest` 换成 `mvn -q -B -o -pl $Target test "-Dtest=!*IntegrationTest,!*IT,!*ContainerTest" "-DfailIfNoTests=false"`，prompt 同步；
   - OpenCode 改完先候选提交再 verify；verify 失败按 `$Rollback` 真正 `git reset`，并保证下次调 galamoth 前树干净；builtin soft 回滚后先清理脏树；PASS 后先 commit 再末轮 verify/baseline；
   - verify 调用加 `--ids`（从 bundle manifest 取），去掉无效 `--rollback`；
   - STEP0 同时检查 `cfd-fixer.md` 存在。
4. 若 CacheGuardAspectTest 是真 bug → 先让 cfd-fixer 只修这一个（小范围、易验证），绿了再进 payment。
5. 换强模型，DryRun 核 1-2 条 High 的 file:line（10s/条），确认非幻觉。
6. 正式 `-MaxRounds 5 -Rollback soft`（或先用 §9 单步手动闭环跑 1 轮）→ `git diff` 人审 → `verify-report.md` 必须 PASS → push。

---

## 12. 诚实声明与安全边界

- `verify` 只证明"目标 finding 在当前扫描里消失 + 测试通过"，**不证明"修对了"**，残留 finding 可能仍在（recall≈60–90%）；**最终必须人审 `git diff` 后才能 push**。
- **v0.2.26 的 verify 已应用 `decisions.json`**（`src/verify.js:74-80`，实测通过）；旧稿"verify 复扫路径没应用它（雷A）"结论作废。若 CFD 仍见 149 阻断，按 §6 雷A 排查，不要先改 verify。
- `exit 0` / `CLEAN` / `blocking=0` 只代表"工具在其覆盖范围内没拦"，不代表"项目安全/正确"；发现工具说没问题而项目实际有问题（漏报/假绿/误标/legacy 掩盖）时，按 §8 的 SOP 处置，不要靠改黑名单或跳过测试"做绿"。
- 105 条 false_positive / 144 条误报 / 149 条阻断三个数字互相矛盾，待用实际 `decisions.json` 与 `verify-report.md` 核对。
- **verify 本身不回滚**；回滚只在 `src/apply.js`（`fix --apply` 内部），且 `soft` 保留改动在暂存区。runner 当前：OpenCode 改完不提交就 verify → G0 26；失败不 reset → 下轮 commit 固化；成功不提交 → 末轮 G0 26（雷C）。
- **`--ids` 写错会假绿**：指向不存在目标的 `--ids` 会被判 RESOLVED（`verify.js:100-104`），所以 ids 只能从 bundle manifest 取；`--no-test` 只适合用来查阻断数，不能当验收。
- **AI 权限边界**：cfd-fixer 的 write/edit/bash 是 allow（frontmatter），"不改 pom、不 @Disabled、不删测试、只修 5 类"只靠 prompt 约束，**没有机器强制**；每轮必须人审 `git diff`（尤其 pom.xml、测试文件）。
- **G0 的 `--trust-repo`** 只应在本机可信仓库使用（它跳过 hooks/filter/危险构建插件检查），且不跳过脏工作区检查。
- 本包不改 galamoth 源码；雷B 的测试命令与雷C 的提交/回滚都只需改 runner（`cfd-ai-fix.ps1`）即可落地。
- 所有环境坑（PATH/编码/引号/spotbugs/surefire）的绕过法部分尚未写进 runner，按 §6/§11 落地；根因修复列为后续。

---

## 13. 正式跑前检查清单（逐项打勾）

- [ ] `git status --short` 为空，已记录起始 commit（回滚点）；确认当前分支不是 main 或已建备份分支。
- [ ] `backend\.opencode\agents\` 下 `cfd-audit.md`、`cfd-fixer.md` 都存在；`opencode debug agents` 列出两者且无 skipped/error。
- [ ] `-Model` 是强模型（非 `*-flash-free`），且命令里显式传入。
- [ ] `backend\.galamoth\decisions.json` 存在且合法；从 `backend` 跑 `verify --no-test` 的阻断数为 0（或已明确列出剩余阻断项及原因）。
- [ ] 确认 `backend/.galamoth/`（verify-report、first-use、apply-report 等）已被 `.gitignore` 忽略或已提交：git 根是 CFD 时，G0 的 `.galamoth/` 豁免不覆盖 `backend/.galamoth/`（`src/g0.js:110,117`），否则写报告后下一次调用会被 G0 26 拦。
- [ ] 雷B 的 B-1/B-2/B-3 已跑：知道 payment 单模块单测是绿/红/无测试；runner 的测试命令已改为不带 `-am` 的版本（否则正式循环必失败）。
- [ ] 雷C 已处理：runner 已实现"改完先提交候选 → verify → 过则保留/不过则 reset"，或本轮改用 §9 单步手动闭环；确认 `verify` 调用不再依赖无效的 `--rollback`。
- [ ] 每轮结束后人工检查：`git log --oneline -3`、`git diff`、`.galamoth/verify-report.md`；确认没有 @Disabled/删测试/无关 pom 改动。
- [ ] 最终 push 前：verify-report 结论为 PASS（不是仅 SKIPPED/--no-test），全量测试命令与预期一致，完整 diff 已人审。
- [ ] 异常回滚预案：`git reset --hard <起始commit>`（仅限确认起始树干净且改动范围已知）。
- [ ] 已知工具边界与漏报处置：明确 CLEAN/exit 0 不等于项目无问题；若发现漏报/假绿/误标，按 §8 流程固定证据、纠正 decisions/suppress/baseline、补红→绿回归测试并记漏报台账。

---

## 14. 工具价值评估与免费替代品（选型参考）

> 外部工具状态截至 2026-12，许可证/免费范围以官方文档为准。

### 14.1 结论先说

- **如果只保留一个价值（最优价值/护城河）**：**把 AI 改码从"不可信的自动修改"变成"可机器验收、不达标自动回滚的受控变更"**——即 bundle → 领域 prompt → 候选提交 → `verify` 目标级复扫 + 真实测试 → 过则保留/不过 `git reset` → decisions/baseline 留痕。一句话：**它不是"更会找漏洞"，而是"更敢让 AI 改漏洞"**。OSS/商业 SAST 强在"找"，AI 工具强在"改/建议"，但"单条 finding 是否真消失 + 测试是否真绿 + 不绿自动回滚"的本地强门禁，是它们没有的。
- **作为"通用 SAST 扫描器"：价值不高，不建议继续投入做检测引擎/规则库。** Semgrep CE、CodeQL、SonarQube Community Build、SpotBugs+FindSecBugs、Gitleaks/TruffleHog、Trivy/OSV-Scanner 都已成熟且免费，galamoth 的正则 + 熵启发式在检出率与误报上都打不过（CFD 实测 144 条熵误报就是证据）。
- **作为"AI 改码的验收/回滚编排层 + 支付领域 5 类逻辑审计规范"：有中高价值**，这是免费 OSS 没有现成替代的部分：
  1. bundle → AI 修 → 候选提交 → `verify` 双闸（目标消失 + 测试绿）→ 保留/回滚，直接针对"AI 说修好了但实际没修/改坏"；
  2. 5 类支付逻辑 bug（IDOR / 余额竞态 / 回调验签+金额重算+重放 / JWT alg / 请求值拼 SQL）的 agent 规则与证据链要求，通用 SAST 对跨文件逻辑 bug 覆盖很弱；
  3. decisions 台账 + baseline 棘轮 + suppress 的治理闭环（误报留痕、老债不阻断、新债阻断）。
- **但当前 ROI 是负的**：3 轮全回滚 + 144 条熵误报 + runner 雷B/雷C 未修。在修好 runner、压低误报、跑出第一批 `verify` PASS 的真实修复前，不要再加新功能。
- **建议定位**：保留 galamoth 作为**编排/门禁层**，用成熟 OSS 替换其扫描能力（JSON/SARIF 适配器接入），精力只投在"verify 闭环 + 领域 agent 规则 + 台账治理"。

### 14.2 免费/成熟替代品对照（按能力）

| 能力 | 免费/成熟工具（许可证或免费范围） | 强项 | 局限 | 与 galamoth 的关系 |
|---|---|---|---|---|
| SAST 规则扫描 | **Semgrep CE**（开源免费，YAML 规则，Java/Spring 支持好；CE 以单文件/单函数内分析为主，跨文件污点、Secrets 验证属付费版） | 上手快、自定义规则容易、扫描快 | 跨文件/跨过程分析弱；误报仍需规则调优 | 可替换 scan 的正则通道；用自定义规则补 MyBatis `${}`、JWT alg 等 |
| 深度数据流 SAST | **CodeQL**（公共仓库免费；私有仓库需 GitHub Code Security/GHAS 许可）；Joern / Infer（开源，跨过程强但门槛高） | 污点/数据流强，Java 生态成熟 | CodeQL 私有仓收费、QL 学习成本高 | 私有 CFD 仓若不想买 GHAS，可用 Semgrep + LLM agent 补 |
| 代码质量 + 安全看板 | **SonarQube Community Build**（自托管免费；社区版无分支/PR 装饰等企业功能） | Java/Spring 规则多、Issue UI/Quality Gate 成熟 | 深度污点与逻辑漏洞有限；企业功能付费 | 可替代 galamoth 的报告/门禁展示；galamoth 只留 AI 闭环 |
| Java 字节码扫描 | **SpotBugs + FindSecBugs**（LGPL，免费） | Java 常见漏洞模式（注入、XXE、弱加密等）成熟 | 方法内模式为主，查不出业务逻辑/竞态 | 与 galamoth 互补，建议接入 CI |
| 密钥扫描 | **Gitleaks**（MIT）、**TruffleHog**（AGPL，商用注意许可证）、**detect-secrets**（Apache 2） | 支持 git 历史、规则/校验更成熟、误报远低于纯熵启发式 | 仍需 allowlist 治理误报 | 直接替换 `secret-entropy`；galamoth 的 144 条误报主要来自熵启发式 |
| 依赖/供应链 | **OSV-Scanner**（Apache 2）、**Trivy**（Apache 2）、OWASP Dependency-Check（Apache 2）、Dependabot/Renovate | 漏洞库新、覆盖 Maven/npm/pip/Go、持续更新 | 升级决策仍需人/AI | 替换 cve.json 静态表；修复仍走 AI/人 |
| 自动修复/重构 | **Semgrep autofix**（规则内自动修，免费）、**OpenRewrite**（Apache 2，Java 重构配方）、**Error Prone**（Apache 2） | 确定性改写、可审计 | 只覆盖模式化问题，不修业务逻辑 | 替代/补强 builtin 的确定性修复 |
| AI 改码代理 | **OpenCode**（已用）、**OpenHands**（MIT）、**Aider**（Apache 2）、**Cline**（Apache 2） | 能读跨文件、生成补丁与测试 | 工具免费但 LLM 调用要钱；只负责"改"，不负责独立验收/回滚 | 与 galamoth 的 verify/rollback 编排互补，不是替代 |
| 商业免费额度 | Snyk Free、GitHub Copilot/CodeRabbit/Qodo 免费档等 | 开箱即用、体验好 | 私有仓/团队功能/调用次数受限，企业代码需评估合规 | 可作为补充，不作为自托管主方案 |

### 14.3 针对 CFD 5 类 bug 的覆盖现实

| bug 类 | 免费 OSS 能覆盖多少 | 建议 |
|---|---|---|
| 请求值拼 SQL | Semgrep 自定义规则（MyBatis `${}` / JDBC 拼接）+ CodeQL 污点 + Sonar，覆盖较好 | 交给 OSS 扫描；galamoth 只做验收/补充 |
| 硬编码密钥 | Gitleaks/TruffleHog 远好于熵启发式 | 替换 `secret-entropy`；保留 allowlist 治理 |
| JWT alg 未校验 | Semgrep/CodeQL 可写规则查 alg 白名单与解析 API；升级新版 jjwt（默认要求 alg）更根本 | 规则 + 库升级双管齐下 |
| IDOR（缺 user_id 过滤） | 通用 SAST 很弱（需 Controller→Service→Mapper 跨层语义） | LLM agent + 人审 + 集成测试；Semgrep 只能查明显模式 |
| 余额竞态 / 支付回调重放 | 静态工具基本查不出（涉及时序/并发/业务语义） | LLM agent 规则 + 并发/重放测试（红→绿）+ 人工审计；这是 galamoth agent 的真正价值点 |

### 14.4 落地建议（按性价比排序）

1. **先修 runner 雷B/雷C**（小改动、立刻让闭环成立），用 1 个真实 High 跑通"红→改→verify PASS→人审"全流程，拿到第一个正 ROI 证据。
2. **引入 Gitleaks/TruffleHog + Trivy/OSV-Scanner** 替换熵扫描与静态 CVE 表（或把它们的 JSON 输出作为 galamoth 输入），先把 144 条误报压下去。
3. **用 Semgrep CE 写 3–5 条 CFD 专属规则**（MyBatis `${}`、JWT alg、危险日志/拼接）作为 scan 补充通道；跨文件/逻辑类继续交给 LLM agent + 测试。
4. 只有"OSS 扫描 + galamoth 编排/验收 + 领域 agent"跑出稳定收益后，才考虑继续投入自研检测/规则；否则把 galamoth 冻结在"支付模块 AI 修复门禁"这个窄定位上。
5. **用数据决策**：记录每轮 verify PASS 率、真实修复数/周、误报率、人审耗时、回滚率；连续 2–3 周没有正收益就切换为"纯 OSS 扫描 + 人工/轻量脚本验收"。

---

## 15. 收费替代品（商业方案，选型参考）

> 状态截至 2026-12，产品能力/价格以厂商官网与 POC 为准；多数企业级 SAST 为"按开发者/年"或"询价制"，SaaS 上云需评估私有代码合规。

### 15.1 结论先说

- **商业工具可以替代 galamoth 的"扫描 + 误报治理 + AI 自动修"大部分能力，而且更准**（跨文件污点、Secret 验证、SCA、合规报告都是现成的）。
- **但没有商业产品开箱即用等价替代"支付领域 5 类逻辑审计 + AI 改码后独立 verify + 自动回滚 + decisions 台账"这一整套闭环**：
  - IDOR / 余额竞态 / 支付回调金额重算与重放，商业 SAST 也基本查不出，仍要靠领域规则/LLM 审查/动态验证/并发测试；
  - "AI 改完 → 重扫目标消失 + 测试绿 → 否则回滚"最接近的是"AI 修 PR + CI required checks + 分支保护 + 失败自动 revert PR"，不是本地工作区的自动 reset。
- **可完全替换的路径**：商业 SAST（Semgrep Pro / Snyk / Checkmarx One / Fortify / Veracode / GitHub Code Security / SonarQube 商业版）+ CI 门禁 + AI 修复 PR + 人审；**仍需自留一层很薄的验收脚本**（几行 CI：re-scan 目标 + 跑测试 + 失败关 PR/revert）。
- **不划算的情况**：只为了"扫密钥/拼 SQL/依赖"就买企业级 SAST，成本通常远高于 Gitleaks+Semgrep CE+Trivy 组合；只有需要合规审计、统一看板、多语言/多形态覆盖、厂商支持时才值得付费。

### 15.2 商业方案对照（按定位）

| 类别 | 代表产品 | 强项 | 与 galamoth 的关系/局限 |
|---|---|---|---|
| 综合 AppSec 平台（SAST+SCA+Secrets+IaC+AI 修复） | **Snyk**（Code + Agent Fix + SCA）、**Semgrep AppSec Platform**（Pro/Enterprise：跨文件污点、Secrets、Supply Chain、Assistant/Autofix）、**Checkmarx One**（SAST/SCA/API/IaC + AI 修复）、**Veracode**（SAST/SCA/DAST + Veracode Fix）、**Fortify**（OpenText SAST/SCA/DAST） | 检测准、误报治理成熟、IDE/PR/CI 集成全、报告合规；自带 AI 修复建议/候选修复 | 可直接替换 scan + builtin 修复 + 大部分台账展示；但查不出支付业务逻辑/并发/重放，也不提供本地自动 rollback |
| 代码平台原生安全 | **GitHub Code Security / GHAS**（CodeQL + Copilot Autofix + code scanning）、**GitLab Ultimate**（SAST/DAST/SCA/依赖/漏洞管理） | 与 PR/分支保护/required checks 天然集成；Java 数据流强（CodeQL）；Copilot Autofix 可直接出修复 PR | 若代码已在 GitHub/GitLab，替换成本最低；私有仓需相应付费许可；仍无"工作区自动回滚" |
| 代码质量+安全一体化 | **SonarQube Server / Cloud 商业版**（含 AI CodeFix、Advanced Security 等付费能力） | Java/Spring 规则全、Quality Gate、Issue 管理/审计成熟 | 替换 galamoth 的报告/门禁/部分台账；深度污点与业务逻辑仍弱 |
| AI 代码审查/修复（PR 级） | **Qodo Merge**、**CodeRabbit**、**Greptile**、**Corgea**、**Pixee**（SAST 修复）、Endor Labs AI remediation | 跨文件理解、PR 评论/修复建议、可生成测试 | 可替代 cfd-fixer 的部分工作；但没有"独立 verify + 回滚"强制闸，仍需 CI 测试兜底与人审 |
| 业务逻辑/越权/重放动态验证 | **XBOW**（自主渗透测试）、API 安全（Salt Security、Traceable、42Crunch、Wallarm）、DAST（Burp Suite Enterprise、Invicti、StackHawk、Bright） | 能动态验证 IDOR/鉴权绕过/重放/业务滥用类问题（SAST 的盲区） | 补 galamoth 的漏报面，但不直接改码/回滚；适合对支付/鉴权接口做上线前验证 |
| 国内厂商（合规/本地化/信创） | 奇安信代码安全（代码卫士/代码审计）、开源网安 SourceCheck、思客云 CodePecker、海云安、悬镜安全（OpenSCA/灵脉）、安恒信息等 | 本地部署、等保/合规报告、中文支持、采购流程成熟 | 适合政企/金融合规场景；具体 Java 规则深度、AI 修复、误报率需 POC 验证 |

### 15.3 按场景的选型建议

1. **代码在 GitHub、想最省事**：GitHub Code Security（CodeQL + Copilot Autofix）+ 分支保护 + required checks + 测试；把 galamoth 缩成"领域 prompt + 验收脚本"。
2. **想最贴近 galamoth 的"自定义规则 + 自动修"**：Semgrep AppSec Platform（Pro/Enterprise，跨文件污点 + Secrets + Supply Chain + Assistant/Autofix，可写 MyBatis `${}`、JWT alg 等自定义规则），替代 scan/builtin 大部分。
3. **企业合规/等保/多形态（SAST+SCA+DAST+API）**：Checkmarx One / Fortify / Veracode，走询价与 POC；适合需要审计报告、厂商支持、统一 ASPM 看板的团队。
4. **已有 SonarQube 生态**：SonarQube 商业版 + AI CodeFix，补 Quality Gate 与 Issue 治理。
5. **只想加强 AI 改码准确性**：Qodo Merge / CodeRabbit / Greptile 做 PR 审查与测试生成，Corgea/Pixee 做 SAST 修复候选；CI 里保留"重扫 + 测试 + 失败 revert"的硬门。
6. **重点验证支付越权/重放/业务逻辑**：在 SAST 之外加 XBOW 或 API 安全/DAST 做动态验证（上线前/定期），这是商业 SAST 替代不了的部分。
7. **国内金融/政企合规**：奇安信/开源网安/思客云/海云安/悬镜等本地化厂商 POC，重点考 Java/Spring 规则覆盖、误报率、AI 修复可用性、私有部署与报价。

### 15.4 成本与取舍（务实判断）

- 商业企业级 SAST 通常按开发者/年或项目询价，年度成本往往数万到数十万人民币起（企业级/全形态更高）；免费 OSS 组合（Semgrep CE + Gitleaks + Trivy/OSV + SpotBugs/FindSecBugs）成本接近 0，但需要自己维护规则与误报。
- 付费买到的是：**更准的检测 + 合规报告 + 厂商支持 + 统一看板**；买不到的是：**你司支付业务语义、AI 改码验收闭环、自动回滚**——这部分仍需自建（哪怕只是薄脚本）或人工。
- 若预算有限，优先级：**先修 runner 雷B/雷C → 上 Gitleaks/Trivy/Semgrep CE → 有合规/规模需求再买 Semgrep Pro / Snyk / GitHub Code Security / Checkmarx 等**；不建议为了"替代 galamoth"直接买最贵的企业级套件，除非合规或审计是硬需求。

---

## 16. 能否深耕做成工具（产品化评估）

> 详细产品需求文档见：`docs/PRD-PatchGate-AI改码独立验收门.md`（工作名 PatchGate）。

### 16.1 定位：换赛道，不做扫描器

- **要做**：**模型无关的"AI 改码独立验收门"**（Model-agnostic AI Patch Verification Gate）——"不信任 AI 的修改，只信任验证结果"。
- **不做**：通用 SAST 扫描器（拼不过 Semgrep/CodeQL/Snyk/Sonar）、AI 编码代理（接任意代理即可）、AI 代码审查工具（评论类赛道拥挤）。
- **产品一句话**：接收任意 AI 代理产出的补丁 → 目标 finding 是否真消失 + 测试是否真绿（防跳过/弱化）+ 无新增高危 + 未碰禁止路径 → 过则保留/不过自动回滚 → 输出可审计报告。

### 16.2 为什么有机会 / 为什么难

- **机会**：AI 编码代理普及后"假修/改坏/无证据"是普遍痛点；商业 SAST 只验证自家规则命中，不验任意 AI 补丁；平台绑定强，缺 repo-local、模型无关的独立验收层；金融/支付对 AI 改资金代码有合规证据刚需。
- **难点**：巨头会补功能（GitHub/Snyk/Semgrep/Sonar 都在往"修+验"延伸）；自研扫描是负资产必须改适配器；测试绿 ≠ 修对了（弱测试/排除集成测试会假绿）；多语言构建适配与沙箱执行成本高；纯脚本门禁付费意愿低，必须绑定合规/领域包/支持。
- **现有资产**：galamoth 的 `verify`（目标级复扫+测试）、`apply`（候选提交+回滚）、`dispose`/`baseline`（台账/棘轮）、`bundle`（修复包）、CFD 试点；缺的是通用化与闭环真正跑通。

### 16.3 路线图（摘要）

- **Phase 0（2–3 周）**：修雷B/雷C；CFD 跑通 5–10 个真实修复，拿到 PASS 率/回滚率/人审耗时基线（跑不通就没有产品）。
- **MVP v0.1（4–6 周）**：CLI `patchgate run`（隔离 worktree + 应用补丁 + 策略 `policy.yml` + 目标级复扫 + 测试执行/防假绿 + 自动回滚 + JSON/MD 报告）；GitHub Action / GitLab CI 模板；支付领域包 v0（5 类清单/提示词/测试模板）。
- **V1 v0.2（8–12 周）**：多扫描器适配（Semgrep/Gitleaks/Trivy/OSV）、PR 评论、台账/基线、多模型交叉、pack 机制。
- **V2 v1.0**：企业版（SSO/RBAC、审计签名、合规报告、看板、私有部署支持）。

### 16.4 商业模式与止损

- **Open-core**：CLI/验收引擎开源（许可证待决策，当前仓库 `UNLICENSED`）；企业版收费（审计台账/签名、合规报告、策略包、支持）。
- **切入点**：先做金融/支付垂直的"AI 改码安全门"（合规预算，付费意愿高于研发效率预算），再横向复制。
- **止损线**：3 个月试点后拿不到 3 个团队使用、verify PASS 后真实修复 < 10 个/月、或人审耗时没降 50% 以上 → 冻结为内部薄工具，停止重投入。
- **第一优先级仍是**：修好雷B/雷C，用 CFD 跑通第一个 `verify PASS` 的真实修复——这是所有产品化的前提。
