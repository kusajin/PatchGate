#!/usr/bin/env bash
# 一键运行 PatchGate 多模型交叉验证（bash / Git Bash / Linux / macOS）
# 用法：./scripts/cross.sh [--spec <file>] [--strict] [--json] ...
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$HERE/cross.js" "$@"
