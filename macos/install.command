#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/bin:/usr/local/bin:${PATH:-/usr/bin:/bin}"
if ! command -v node >/dev/null; then
  echo '请先安装 Node.js 22.13 或更高版本，再重新运行本安装器。' >&2
  exit 1
fi
exec node setup.cjs "$@"
