# payment-v0 —— 支付/资金场景规则包

覆盖 5 类支付逻辑 bug：

1. `idor` 越权访问（IDOR）
2. `balance-race` 余额/额度竞态
3. `payment-callback` 支付回调（验签/金额重算/重放）
4. `jwt-alg` JWT alg 未校验
5. `sql-concat` 请求值拼接 SQL

## 组成

- `pack.yml`：元数据、5 类 bug、安全不变量、禁止路径、测试策略、人审清单引用
- `rules/payment-rules.yml`：确定性规则（示意，需 Semgrep CE 校验；V1 接入适配器）
- `prompts/audit.md`、`prompts/fix.md`：审计/修复提示词模板（占位符由调用方替换）
- `tests/templates/`：5 个红→绿测试模板（Java/JUnit 5 骨架）
- `checklist.md`：人审必查清单

## 校验

```bash
node bin/patchgate pack validate packs/payment-v0
```

## 说明

- 测试文件策略：**允许新增测试文件**（红→绿要求），**禁止修改/删除已有测试文件**（`test_policy.forbid_modify_existing_tests: true`）；因此 `forbidden_paths` 不包含 `**/src/test/**`。
- 规则仅做定位提示；跨层逻辑（IDOR/竞态/重放）最终靠红→绿测试 + 独立复扫 + 人审清单判定。
- 扫描支持内置 `galamoth-scan` 与外部扫描器预设（Semgrep/Gitleaks/Trivy/OSV）+ 任意 SARIF 适配；外部扫描器失败按 `ENV_UNAVAILABLE(2)` fail-closed。外部扫描器为权威时可把内置扫描设为 `mode: advisory`。
