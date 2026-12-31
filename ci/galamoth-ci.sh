#!/usr/bin/env bash
# galamoth-ci.sh —— CI 薄封装（给 GitHub Actions / GitLab CI / 本地 pre-push 用）
# 语义：只阻断、绝不自动改代码或 reset（回滚是本地 fix --apply 的事，CI 不碰）
# 退出码契约：0 放行 | 1 安全阻断 | 2 配置/环境错误 | 3 用法错误
set -uo pipefail
REPO="${GALAMOTH_REPO:-$(pwd)}"
BASE="${GALAMOTH_BASE:-HEAD}"
STRICT="${GALAMOTH_STRICT_COVERAGE:-0}"
NO_BL="${GALAMOTH_NO_BASELINE_CHECK:-0}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ARGS=(--repo "$REPO" --base "$BASE" --json-out "$REPO/.galamoth/ci-decision.json")
[ "$STRICT" = "1" ] && ARGS+=(--strict-coverage)
[ "$NO_BL" = "1" ] && ARGS+=(--no-baseline-check)
command -v node >/dev/null 2>&1 || { echo "galamoth-ci: 需要 node"; exit 2; }
node "$HERE/galamoth-ci.js" "${ARGS[@]}"
rc=$?
case "$rc" in
  0) echo "galamoth-ci.sh: PASS" ;;
  1) echo "galamoth-ci.sh: BLOCK —— 有安全阻断项，PR 不得合并" >&2 ;;
  2) echo "galamoth-ci.sh: ERROR —— 配置/环境问题，先修环境再重跑" >&2 ;;
  *) echo "galamoth-ci.sh: 未知退出码 $rc" >&2 ;;
esac
exit "$rc"
