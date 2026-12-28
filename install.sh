#!/bin/sh
set -eu
cd -- "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
command -v uv >/dev/null 2>&1 || { echo '需要 uv 和 Python 3.12+。'; exit 1; }
command -v npm >/dev/null 2>&1 || { echo '需要 Node.js 20.19+ 和 npm。'; exit 1; }
if [ ! -x .venv/bin/python ]; then
  uv --cache-dir .cache/uv venv --python 3.12 .venv
fi
uv --cache-dir .cache/uv pip install --python .venv/bin/python -r requirements.lock
cd client
npm ci --cache ../.cache/npm --no-audit --no-fund
npm run build
printf '\n安装完成。运行 ./Start\\ 材研.command 或 .venv/bin/python scripts/start.py\n'
