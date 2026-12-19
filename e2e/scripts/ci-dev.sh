#!/usr/bin/env bash
# 跨平台（macOS / Linux）dev E2E 启动与清理脚本：通过 Node detached 进程组管理全部 fixture，
# 不再依赖 Linux 专属 setsid；异常退出与信号中止均保证清理全部子进程组并透传退出码。
set -euo pipefail
cd "$(dirname "$0")/../.."
exec node e2e/scripts/run-dev-ci.mjs "$@"
