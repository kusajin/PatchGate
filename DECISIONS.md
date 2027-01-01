# PatchGate 决策记录（DECISIONS / ADR）

- 更新：2026-12-31
- 用途：记录已经做过的关键技术/产品决策及其理由，避免后人重复争论。新决策按模板追加，**不改写旧记录**（若推翻旧决策，新增一条并标注「supersedes ADR-xxx」）。

## 模板

```
### ADR-xxx 标题
- 日期 / 状态：Accepted / Superseded / Deprecated
- 背景：当时面临的问题或约束
- 决策：选择了什么
- 理由：为什么这样选
- 影响：带来的代价/后续约束
```

---

### ADR-001 用 Node 纯 JS（暂不迁 TypeScript）
- 日期：2026-12-30 / 状态：Accepted
- 背景：PRD §18 原建议 MVP 用 TypeScript；实际实现全程用 Node 纯 JS。
- 决策：继续 Node 纯 JS，可选 JSDoc + `// @ts-check`；TS 迁移延后。
- 理由：现有 galamoth 全是 JS/Node，团队熟悉；零依赖、`npx` 零安装；当前代码规模与维护者数量下，TS 的类型收益不足以抵消迁移成本。
- 影响：类型安全靠测试 + 运行时 schema 校验兜底；待维护者数量、SDK 发布、代码规模或 GUI/IDE 需求出现时再评估迁移。

### ADR-002 台账用 HMAC-SHA256 对称签名（非 Ed25519）
- 日期：2026-12-30 / 状态：Superseded by ADR-014（HMAC 作为向后兼容选项保留）
- 背景：需要防篡改的审计台账，签名算法有对称/非对称可选。
- 决策：JSONL 哈希链 + 可选 HMAC-SHA256 签名（`PATCHGATE_LEDGER_KEY` 或 `policy.ledger.sign_key_env`）。
- 理由：实现简单、零额外依赖、单团队内验签足够；密钥不入 policy/报告/台账。
- 影响：HMAC 需要共享密钥，跨组织多方验签不便；后续由 ADR-014 补 Ed25519 非对称签名。

### ADR-003 隔离 git worktree，取代修补旧 runner
- 日期：2026-12-30 / 状态：Accepted
- 背景：旧 CFD runner 存在雷B（测试命令 `-am`）、雷C（改完不提交 / 失败不回滚 / 成功不提交）。
- 决策：不修旧 runner，改为在隔离 `git worktree` 内应用补丁、候选提交、运行门禁，失败直接销毁 worktree，原仓库零改动。
- 理由：隔离从根上消除「脏工作区/未提交/回滚不干净」一类问题，比逐条修补 runner 更可靠。
- 影响：需要 git 可用；每次运行有 worktree 创建/清理开销。

### ADR-004 `targets.mode: diff` 允许无预设目标
- 日期：2026-12-30 / 状态：Accepted
- 背景：真实 PR 往往没有「预先存在的目标 finding」，但需要门禁「不引入新增高危 + 测试通过 + 无策略违规」。
- 决策：新增 `targets.mode: diff`，省略 `--targets/--findings` 时允许运行，PASS 原因明确标注 diff 模式；显式提供目标时仍执行补丁前命中校验（`INVALID_TARGET(5)` 不放松）。
- 理由：让任意 PR 都能接入门禁，同时不削弱 resolve 模式的防假绿。
- 影响：diff 模式**不证明修对了缺陷**，只证明未引入新债；合并前仍需人审。

### ADR-005 `rules.lock` 哈希前做换行归一化
- 日期：2026-12-30 / 状态：Accepted
- 背景：Windows(CRLF) 生成的 `rules/_meta/rules.lock` 在 Linux runner 上判 `RULES_TAMPERED(24)`，导致真实 CI 失败。
- 决策：`src/g0.js` 的 `hashRulesDir` 在哈希前把 `\r\n` 归一化为 `\n`，并重生成 lock（`sha256:902c325fac077d2f`）。
- 理由：规则文件内容不应因操作系统换行差异被判篡改。
- 影响：lock 摘要与平台无关；修改规则文件内容仍需重生成 lock。

### ADR-006 误报治理用「过滤 + 显式抑制 + advisory」，不静默忽略
- 日期：2026-12-30 / 状态：Accepted
- 背景：内置 `secret-entropy` 对代码片段/中文自然语言/占位符误报，vendored 文本触发 `secret-hardcoded`。
- 决策：① 启发式层加代码片段/中文/占位符过滤与多字面量正确扫描；② policy 新增 `suppressions[]`（ruleId/file glob + reason/expires）；③ `scanners[].mode: advisory` 允许降级非阻断。
- 理由：误报会拖垮门禁信任；但抑制必须**留痕**（报告 `suppressed` + Markdown），不允许运行时静默忽略。
- 影响：`suppressions` 需随 PR 评审；advisory 只影响阻断语义，不影响报告可见性。

### ADR-007 复合 action 在 FAIL 路径下必须保留真实退出码并发布反馈
- 日期：2026-12-30 / 状态：Accepted
- 背景：PR #3 违规探针暴露两个 FAIL 路径缺陷：`pr-summary.js` 对 FAIL 返回 3 导致后续 status/评论被跳过；GitHub composite bash 默认 `-e` 使真实 exit 7 被降级为 3。
- 决策：`node "$PG_SUMMARY" ... || true` 容忍其退出码；门禁调用前后 `set +e` / `set -e` 并显式 `exit 0`，由最终步骤按 `exit.txt` 强制真实退出码。
- 理由：FAIL 路径必须既发反馈（评论 + status）又保留真实退出码，否则门禁形同虚设或无法定位。
- 影响：composite action 逻辑变复杂，已加回归断言覆盖。

### ADR-008 测试失败诊断写入报告并脱敏
- 日期：2026-12-30 / 状态：Accepted
- 背景：远端测试失败时报告只有「测试失败（exit=1）」，无法定位（曾因 JDK 未固定导致 Lombok 注解处理失效）。
- 决策：`gate.js` 写 `tests.output_tail`（末尾 4000 字符，`redactDeep` 指纹化）；`pr-summary.js` 折叠展示末尾 1800 字符（再 `redactString`）；`redact.js` 新增规则 5 处理含符号高熵 token。
- 理由：没有诊断输出的失败等于不可修；同时日志回显可能含密钥，必须脱敏。
- 影响：报告体积略增；脱敏规则需随新凭据形态维护。

### ADR-009 PR 门禁固定 JDK 17 工具链
- 日期：2026-12-30 / 状态：Accepted
- 背景：ubuntu-latest 默认 JDK 破坏 Lombok 注解处理，Maven 编译 `cannot find symbol: getOccurredAt()`。
- 决策：在 `.github/workflows/patchgate-pr.yml` 与 `ci/github-actions/example-pr-gate.yml` 加 `actions/setup-java@v4`（Temurin 17 + `cache: maven`）。
- 理由：与 CFD 自身 CI 的 `JAVA_VERSION=17` 对齐，避免 runner 默认工具链漂移。
- 影响：接入其他 Java 项目需按项目实际 JDK 版本调整。

### ADR-010 门禁范围不含自研扫描引擎与 AI 编码
- 日期：2026-12-30 / 状态：Accepted
- 背景：产品边界讨论中容易把 PatchGate 做成「扫描器 + 修复器 + 门禁」大杂烩。
- 决策：PatchGate 只做**独立验收门**；扫描降级为内置 adapter + 外部 SARIF 适配；`fixer`/`sqlrewrite` 冻结，不进 gate 核心；不做 AI 编码。
- 理由：聚焦「不信任 AI 修改、只信任验证结果」的差异化定位；避免与成熟扫描器正面竞争。
- 影响：检测能力依赖外部扫描器（semgrep/gitleaks/trivy/osv）或内置基础规则；修复由任意 AI 代理完成。

### ADR-011 提准闭环采用有界重试 + 熔断
- 日期：2026-12-30 / 状态：Accepted
- 背景：AI 修复可能一轮不成，需要反馈重试，但无界重试会烧钱/放大风险。
- 决策：`patchgate loop` 做有界重试（`--max-rounds`），R1 给证据 brief、R2..Rn 给结构化诊断；重复签名触发 `CIRCUIT_BREAKER` 早停，不可重试原因码早停；每轮写同一哈希链台账并附 `loop_id`/`round`。
- 理由：把「失败 → 可执行反馈 → 再试」变成可控闭环，同时防止死循环。
- 影响：需要 `--fix-cmd` 适配任意 AI 代理；台账可按 `loop_id` 聚合统计 `first_pass_rate` / `r2_uplift`。

### ADR-012 外部扫描器 fail-closed
- 日期：2026-12-30 / 状态：Accepted
- 背景：外部扫描器可能未安装/超时/输出损坏。
- 决策：命令失败/超时一律 `ENV_UNAVAILABLE(2)`，绝不视为「无发现」。
- 理由：门禁的可信度来自「不确定即失败」，不能把环境问题当通过。
- 影响：CI 需保证扫描器已安装；本地开发可能因缺工具而失败（这是预期行为）。

### ADR-013 A/B 基准用同一补丁双跑，解耦模型随机性
- 日期：2026-12-30 / 状态：Accepted
- 背景：要证明「门禁比朴素直合更准」，但 AI 每次生成不同补丁，直接比通过率不严谨。
- 决策：`patchgate bench` 对**同一份补丁**分别跑「朴素直接合入」与「PatchGate 完整验收」两臂，输出 `false_green_blocked` / `false_reject` / `gate_interception_rate`。
- 理由：控制变量，才能量化门禁的边际价值。
- 影响：需要预先准备补丁或用 `fix_cmd` 现场生成；当前样本量小（3 缺陷 × 3 变体），大样本基准在 ROADMAP 中期项。

### ADR-014 台账增加 Ed25519 非对称签名（兼容既有 HMAC 链）
- 日期：2026-12-31 / 状态：Accepted（supersedes ADR-002 的「仅 HMAC」约束）
- 背景：HMAC 对称签名要求签名方与验签方共享密钥，跨组织/多方验签与「不可抵赖证据链」场景不合适。
- 决策：
  - `patchgate ledger keygen` 生成 Ed25519 PEM 私钥（0600）/公钥（0644）及公钥指纹。
  - 签名优先级：设置 `PATCHGATE_LEDGER_PRIVKEY`（PEM 内容或文件路径）→ `sig_alg: ed25519`；否则 `PATCHGATE_LEDGER_KEY` → `sig_alg: hmac-sha256`。私钥不入 policy/报告/台账。
  - 验签支持 `--public-key <file|pem>` / `--pubkey-env NAME`（默认 `PATCHGATE_LEDGER_PUBKEY`）与 `--key-env`，同一台账可混合两种算法（迁移期）；对有签名记录缺对应验签材料按 fail-closed 报错。
- 理由：Node 内置 `crypto` 原生支持 Ed25519，零新增依赖；签名方私有私钥、验签方只需公钥；保留 HMAC 以兼容历史台账。
- 影响：`sig_alg` 成为台账签名算法契约的一部分；`requireSignatures` 现在同时覆盖两种算法；跨组织验签可直接分发公钥文件与指纹。

### ADR-015 MCP 工具集不包含任意修复/命令执行入口
- 日期：2026-12-31 / 状态：Accepted
- 背景：MCP 让 AI 代理直接调用 PatchGate，若暴露 `--fix-cmd` 或任意 shell 执行，代理可绕过策略边界。
- 决策：MCP 服务端只暴露 6 个确定性工具（`policy_check`、`brief`、`run`、`diagnose`、`ledger_stats`、`version`）；`run` 仅执行受信任 `policy.yml` 中配置的 `tests.cmd`，不提供 `--fix-cmd`；不监听网络端口，仅 stdio JSON-RPC。
- 理由：把 MCP 定位为「前置自检 + 证据/诊断获取」，修复仍由外部代理完成，验收权始终在门禁；避免代理通过 MCP 提权。
- 影响：`policy.yml` 属于受信任配置，需在 CI/人审侧锁定 policy sha256，禁止 AI 修改策略文件来凑绿。

### ADR-016 变异测试采用跨语言轻量文本级基线，而非直接绑定 PIT
- 日期：2026-12-31 / 状态：Accepted
- 背景：PRD §26.1 要求「变异测试反假测试」，但 PatchGate 是跨语言门禁，不能假定 Java 字节码工具（PIT）可用。
- 决策：`src/patchgate/mutation.js` 只对补丁新增的非测试代码行做 6 类字符串外语义变异（AND_OR / EQ_NE / RELATIONAL / BOOL_LITERAL / ARITHMETIC / NUMERIC_CONSTANT），复用选测命令在隔离 worktree 逐个验证，输出 `test effectiveness score`；默认关闭，通过 `tests.mutation`（`enforce|advisory`、`min_score`、`max_mutants`）启用。
- 理由：零依赖、跨语言、与现有隔离/选测/红→绿机制无缝叠加；先提供低成本基线，再按真实数据决定是否接 PIT。
- 影响：变异覆盖有限（等价变异体可能存活），初期建议 advisory 采集数据；开启后门禁耗时随 `max_mutants` 线性增加。

### ADR-017 PatchGate 独立成新仓库，不合并进 CFD
- 日期：2026-12-31 / 状态：Accepted（用户明确决策）
- 背景：此前在 `kusajin/CFD` 建了 PR #1/#2/#3/#4 用于真实远端验证，其中 vendored `tools/patchgate/` 与 workflow 引发「是否合并进 CFD」的问题。
- 决策：**PatchGate 将拥有独立新仓库；不把 PatchGate 合并到 CFD 仓库。** CFD 上的 PR 仅作为验证记录，后续处置（关闭/删除分支/vendored 副本）单独决策。
- 理由：PatchGate 是模型无关的通用验收门，与 CFD 业务仓库生命周期解耦；避免 vendored 副本与上游代码漂移。
- 影响：新仓库需要独立版本、许可证、README/文档入口与 CI；CFD 侧若要继续使用门禁，应以外部依赖/独立 action 引用新仓库，而非 vendoring。

### ADR-018 采用 MIT 许可证开源
- 日期：2026-12-31 / 状态：Accepted（用户明确决策：`mit`）
- 背景：独立仓库发布后需明确第三方使用/修改/分发的授权边界；此前 `package.json` 为 `UNLICENSED`。
- 决策：采用 **MIT License**，新增根目录 `LICENSE`（`Copyright (c) 2026 kusajin`），`package.json` 设 `"license": "MIT"`；`private: true` 保留，仅防止误执行 `npm publish`。
- 理由：permissive 授权最利于 CLI / CI Action / MCP 在各语言仓库中被集成与二次分发；与种子工程 galamoth 同作者，不存在第三方版权冲突。
- 影响：分发源码或实质部分时须保留版权与许可声明；软件按「原样」提供、不含担保；若后续引入第三方依赖或闭源企业功能，需单独评估 open-core 边界（不影响已按 MIT 发布的代码）。

### ADR-019 findings 来源契约：统一归一化 + fail-closed，拒绝空发现放行
- 日期：2026-12-31 / 状态：Accepted
- 背景：生产 PR 接入 resolve 模式时，findings 可能来自 SARIF 2.1.0（Semgrep 等）或 Gitleaks/Trivy/OSV 原生 JSON；格式不统一、空发现易被误读为「无风险通过」，原生密钥输出还可能携带明文。
- 决策：新增 `src/patchgate/findings.js` 与 `patchgate findings check|to-manifest`；自动识别 `sarif|semgrep|gitleaks|trivy|osv|manifest`，只提取 ruleId/file/line/severity/blocking 并产出规范 targets manifest（`--min-severity` 可选）。坏 JSON、缺文件、未知格式、空发现、绝对路径/`..` 越界路径一律 fail-closed（exit 3）；过滤后无目标时显式警告，不静默放行。
- 理由：与既有 `policy.scanners[]` fail-closed 语义一致；复用 `scanner-presets.normalizeOutput` 避免重复解析器；让「外部权威扫描 → 归一化 → 门禁验收」可审计且无明文泄漏。
- 影响：`--findings` 除了 SARIF/manifest 外，实际生产链路推荐先经 `findings to-manifest` 固化来源哈希；`targets.js:dedupe` 统一省略空 `line` 字段，保证 SARIF 与 manifest 往返目标完全一致。

### ADR-020 采纳业界成熟参照，执行最小决策包（版本 0.1.0 / npm 分发 / 分层沙箱 / 关闭 CFD 验证 PR）
- 日期：2026-12-31 / 状态：Accepted（用户确认「可以」）
- 背景：ROADMAP §6 与发布后遗留多项待决问题（正式版本号、npm 与 open-core、权威扫描器、红→绿回放方式、测试命令安全边界、Windows 优先级、CFD 历史 PR 处置、台账/交叉验证口径、合规模板与定价）。逐项核对公开标准与同类产品后，发现绝大多数已有成熟默认答案，无需自创。
- 参照来源（2026-12-31 检索核对）：
  - 版本：**SemVer 2.0.0** 规则 4/5（0.y.z 为 API 未冻结，1.0.0 界定公共 API；CLI 的公共 API = 子命令、flag、退出码、机器可读输出 schema）。
  - 分发与商业化：npm `bin` + `npx -y`；**Prowler**（Apache-2.0 CLI + 托管 Cloud）、**Semgrep**（Free 10 人/10 仓 → Teams 按席位）、**Gitleaks**（MIT）、**TruffleHog**（AGPL-3.0 反 SaaS）；Open Core Ventures 的「不对 30 分钟可自建的能力收费」原则。
  - findings：**OASIS SARIF 2.1.0** + GitHub code scanning 支持子集（10 MB gzip、`partialFingerprints` 去重）与 SonarQube SARIF 导入字段契约。
  - 验证基准：**SWE-bench** fail-to-pass / pass-to-pass、**SWE-bench Pro V2** 双向门禁（参考补丁必过、空补丁必败）+ 纯净镜像重判 + 反污染；NIST 关于「可信测试须跑在编码代理无写权限的独立 CI job」的建议。
  - 沙箱隔离强度：microVM（Firecracker/Kata）> gVisor > bubblewrap > 普通容器（共享内核，**不是安全边界**）；GitHub Actions ephemeral runner + OIDC 短时凭证 + 最小 `permissions` + `persist-credentials: false`。
  - Windows：GitHub `windows-2025`/`windows-2022` matrix、`fail-fast: false`、显式 `shell: bash`、`core.autocrlf false`；Docker action 在 self-hosted 上要求 Linux（故坚持 composite action）。
  - 度量与合规：**DORA 四项**（中位数 + P90，不排名团队）、**SOC 2**（AICPA TSC，Type I → Type II，CPA 出具，无「证书」）、**ISO 27001:2022** Annex A、**SLSA provenance / in-toto attestation**（SLSA v1.2）。
- 决策（最小决策包，立即执行）：
  1. **正式版本号 `0.1.0`**，脱离种子工程 `galamoth v0.2.26`；命令/flag/退出码/报告 schema 冻结后发 `1.0.0-rc.1` → `1.0.0`。
  2. **以 npm 作为主分发通道**（MIT、`files` 白名单、`npx -y patchgate`），保留 GitHub composite action 与 MCP stdio；**暂不拆 open-core 企业版**，付费边界预留给托管证据历史、SSO、组织策略、合规报告与审计日志。
  3. **测试命令安全边界分三层**：policy 命令白名单/禁改测试（已实现）→ 生产接入强制独立 CI job、无长期 secret → Linux 可选 `bwrap`/gVisor 沙箱；文档明确 Windows/macOS 为降级模式，不宣称容器级隔离。
  4. **CFD 历史验证 PR #1/#2 关闭但不合并**，保留可审计历史与临时分支自然淘汰；按 ADR-017 不 vendoring；PR #5 属 CFD 自身 CI 修复，独立处理。
- 理由：与主流标准/工具对齐，降低企业采用时的认知与合规成本；把不确定事项（open-core 拆分、Windows matrix、SLSA/in-toto 报告、定价）推迟到真实 MR 台账数据出现之后，避免过早锁定。
- 影响：npm 发布需要维护者本地 `npm login` 或 CI `NPM_TOKEN`；本次先完成包结构、版本号、`npm pack` 安装冒烟与 `.github/workflows/publish.yml`（tag `v*` 触发、`--provenance`），实际 publish 待凭据就绪后执行。`bin` 仅暴露 `patchgate`，不再暴露种子名 `galamoth`。
- 补充（发布前实测发现）：npm 上无作用域包名 `patchgate` 已被无关项目占用（`patchgate@0.3.3`，"Policy enforcement and rollback for AI agent code edits"，`shivae372-hub/patchgate`），故定名为 **`@kusajin/patchgate`**（`publishConfig.access: public`，registry 404 确认可用），命令名仍为 `patchgate`。安装方式：`npm i -g @kusajin/patchgate` 或 `npx -y @kusajin/patchgate`。

### ADR-021 补齐 PRD §20 六层判定缺口（CI-05/10/11/12/14）+ L6 人工评审开关；明确 L1–L6 为内部模型并给出业界标准映射
- 日期：2027-01-01 / 状态：Accepted（用户决策：「1.缺失的部分进行补充 2.人工评审这块做个开关 需要就打开就人工评审 关闭就自动」）
- 背景：对照 PRD §20.3 的 14 个 CI 检查项审计，5 项缺失（CI-05/10/11/12/13）、4 项部分（CI-02/03/04/14）。同时确认「L1–L6」是本 PRD 自定义内部检查分层，**不是业界标准**；业界真实分级为 OWASP ASVS 5.0（L1–L3 验证要求）、OWASP SAMM（0–3 + AI 辅助开发指引）、OWASP DSOVS（0–3）、SLSA Build L0–L3、CMMI ML 0–5（组织过程能力，与单次补丁审核无关）。
- 决策：
  1. **CI-10 安全不变量**（`diff.js:scanSecurityInvariants`，`invariants` 默认 enforce）：删除 `@PreAuthorize/@Secured/@RolesAllowed` 等鉴权注解、`@CrossOrigin("*")`、`csrf().disable()`、新增空 catch、MD5/SHA-1/DES/ECB 降级、`@SuppressWarnings` 压制安全告警 → `SECURITY_INVARIANT_WEAKENED` exit 7；advisory 模式进人审风险清单。
  2. **CI-11 反规避**（`gate.js` `anti_evasion` 阶段，默认 advisory）：换规则集（noEnhance）独立复扫 + 字符串拆分/压制注解启发式 → `EVASION_SUSPECTED`；enforce 可升级为 exit 7。
  3. **CI-05 公共契约**（新增 `src/patchgate/contract.js`，复用 `src/apisig.js`，`contract_check` 默认 enforce，仅补丁含 .java）：对临时 base worktree 与候选提交各采一次 public 签名，diff 出类删除/继承变化/方法删除与签名变更/字段删除与类型变更 → `CONTRACT_*` exit 7；新增重载不算违规。
  4. **CI-12 行为副作用**（`scanBehaviorSideEffects`，REVIEW 级）：`@Transactional`/`synchronized` 删除/线程池/超时/缓存注解/`serialVersionUID` 变更进 `behavior_side_effects`，不直接 FAIL，由人审开关消费。
  5. **CI-14 与 L1 细节**：`artifact.forbid_symlink`（默认 true，symlink → exit 7）与 `max_file_bytes`（超限进人审清单）；`scope.default_deny`（未配 allowed_paths 时全量 OUT_OF_SCOPE）；`thresholds.max_hunks`（TOO_MANY_HUNKS）。
  6. **L6 人工评审开关**：`human_review.mode: auto|required|on_risk`（默认 auto）；`required`/`on_risk` 命中风险清单（`risk_checks` 默认含 CONTRACT_CHANGED / BEHAVIOR_SIDE_EFFECT / EVASION_SUSPECTED / SECURITY_INVARIANT_REVIEW / RED_GREEN_COMPILE / ARTIFACT_ANOMALY）时，机械检查通过仍返回 **exit 9 REVIEW**；CI composite action 对 exit 9 放行（PR 评论标注"需人工评审"、commit status 描述 REVIEW）；审批用 `patchgate review approve|reject <台账> (--seq|--run-id)` 追加 `type:"human_review"` 记录进同一哈希链（支持 HMAC/Ed25519），对不存在/非 REVIEW 的 run 挂空审批 fail-closed 拒绝；`ledger stats` 观测口径只统计 run 记录。
  7. **CI-08 口径收紧**：红→绿回放中旧代码编译失败不再算"有效红"——human_review 非 auto 时进人审清单，auto 模式 fail-closed（RED_GREEN_COMPILE）。
  8. **CI-13（JaCoCo 覆盖度）暂缓**：依赖 Java 构建产物解析，待真实目标仓数据后再实现。
- 影响：exit 9 是新增公共退出码（0.x 阶段允许）；`contract_check` 对含 .java 补丁每轮多建一个临时 worktree（用完即删）；反规避复扫在 resolve 模式有目标时多跑一次内置扫描；对外沟通"达标水平"时应使用 ASVS/SAMM/DSOVS/SLSA 的语言，而非宣称"达到 L5"。
