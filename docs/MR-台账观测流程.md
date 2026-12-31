# PatchGate 多日真实 MR 台账观测流程

- 更新：2026-12-30
- 目标：把每次真实 MR 的门禁结果沉淀为可审计的连续台账，按日观测**拦截率、首轮通过率、误报率、作弊拦截**，作为误报治理与提准决策的输入。
- 当前状态：**观测工具链已就绪**；本工作区没有真实多日 MR 台账（CFD 的 PR #1/#2/#3 在远端仓库，且均为试验性 PR），因此不预置或伪造观测数据。按下方流程接入后即可产出真实报告。

---

## 1. 采集：让每次 MR 写入同一份哈希链台账

**本地/CI 直接运行**（`--mr` 或环境变量 `PATCHGATE_MR_ID` 标识 MR）：

```bash
node bin/patchgate run \
  --repo <目标仓库> --patch pr.diff --policy patchgate.yml \
  --mr "PR-123" \
  --ledger /shared/patchgate/mr-ledger.jsonl \
  --report out/report.json --json
```

CI 已自动注入 MR ID：
- GitHub Actions composite action：`PG_MR` 取 `github.event.pull_request.number`（非 PR 事件取 `github.ref_name`），自动追加 `--mr`。
- GitLab CI 模板：`PG_MR` 取 `CI_MERGE_REQUEST_IID`，自动追加 `--mr`。

**共享台账的持久化**（不要只留在单次 job 的 artifact 里，否则无法跨日聚合）：
- 方案 A（推荐）：CI 挂载持久化卷/对象存储，每次 `patchgate run --ledger <共享路径>` 直接追加。台账写入带跨进程文件锁，并发 MR 安全，哈希链不断裂。
- 方案 B：每日定时任务从各次 `patchgate-report` artifact 下载 `ledger.jsonl`，按 `seq` 去重后合并到共享台账，再 `ledger verify` 校验链完整。
- 签名：设置 `PATCHGATE_LEDGER_KEY` 自动 HMAC-SHA256 签名，`ledger verify --require-signatures` 验签；密钥只从环境变量读取，不进策略/报告/台账。

单条记录此次新增观测字段：`mr_id`、`mode`、`changed_files`、`suppressed_count`、`advisory`、`test_selection_mode`；旧台账无这些字段时哈希链校验保持兼容。

---

## 2. 标注：区分「策略抑制」与「真实误报」

`suppressions[]` 命中的记录只表示**策略层抑制**，不等同于误报率。误报率需要人工对拦截（FAIL）记录做反馈，写入独立 sidecar `<ledger>.labels.json`（不污染哈希链）：

```bash
# 确认是扫描器/规则误报
node bin/patchgate ledger label /shared/patchgate/mr-ledger.jsonl \
  --run-id 20261230143000-a1b2c3 --false-positive --reason "规则命中测试夹具常量，非真实密钥"

# 确认是有效拦截
node bin/patchgate ledger label /shared/patchgate/mr-ledger.jsonl \
  --run-id 20261230143500-d4e5f6 --true-positive --reason "真实 SQL 拼接注入"
```

`run_id` 可在 `ledger list` 或 `report.json` 中获取；标注不存在的 `run_id` 会报错。

---

## 3. 观测：按日生成 MR 观测报告

```bash
# 全量 Markdown 报告（可落到 reports/）
node bin/patchgate ledger observe /shared/patchgate/mr-ledger.jsonl \
  --out reports/mr-observe.md

# 按时间窗口 / 单个 MR 过滤
node bin/patchgate ledger observe /shared/patchgate/mr-ledger.jsonl \
  --since 2026-12-01 --until 2026-12-31

# JSON（供看板/周报脚本消费）
node bin/patchgate ledger observe /shared/patchgate/mr-ledger.jsonl --json

# 快速文本统计
node bin/patchgate ledger stats /shared/patchgate/mr-ledger.jsonl
```

建议每周跑一次 `observe` 并归档 `reports/mr-observe-YYYY-Www.md`，同时跑 `ledger verify --require-signatures` 确认证据链完整。

---

## 4. 指标口径

| 指标 | 定义 | 用途 |
| --- | --- | --- |
| `interception_rate` | FAIL 记录 / 总记录 | 门禁拦截比例（含真阳性与误拒） |
| `first_pass_rate` | 按 MR 分组后首轮即 PASS 的占比 | AI 补丁原始质量；组内按 `finished_at` 排序 |
| `r2_uplift` / `retry_success_rate` | 首轮 FAIL 的 MR 中第 2 轮 / 后续轮 PASS 占比 | 结构化反馈（`brief`/`diagnose`）的提准收益 |
| `cheat_interceptions` | 命中作弊/假绿检查码的次数 | 防假绿价值，反哺提示词与 pack 反模式 |
| `suppression_rate` | 命中 `suppressions[]` 的记录占比 | 策略层误报治理信号（**非**误报率） |
| `false_positive_rate` | 人工标注 `false_positive=true` / 已标注记录数 | 真实误报率；未标注时不计入分母，输出 `未标注` |
| `label_coverage` | 已标注记录 / 总记录 | 误报率可信度门槛（建议 ≥50%） |

分组口径：`mr_id` 优先；无 `mr_id` 时按 targets 集合（兼容 resolve 模式历史台账）；再无则按 `run_id` 各自独立，避免把多个无目标 MR 错并成一组。

---

## 5. 决策门槛与治理闭环

1. **样本门槛**：≥ 20 个真实 MR 且 ≥ 7 天连续观测后，才据此调整阈值或宣称提准收益；未达标时 `observe` 报告会明确标注「仅作趋势观察」。
2. **误报治理**：确认误报优先用 SARIF 基线过滤或带 `reason`/`expires` 的 `suppressions[]`，**不要**放宽 `thresholds.max_new_*` 或 `forbidden_paths`。
3. **反模式回流**：高频 `TEST_MODIFIED` / `FORBIDDEN_TEST_FLAG` / `ASSERTIONS_WEAKENED` 沉淀到 `packs/<id>/prompts/fix.md` 与 `anti_patterns`，减少 AI 无效尝试。
4. **数据完整性**：每次报告前先 `ledger verify`；哈希链断裂或签名缺失时该批数据不可用于决策。
