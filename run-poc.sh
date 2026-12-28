#!/bin/sh
# Pin storage to this isolated checkout, even when another data dir is exported.
set -eu
poc_root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$poc_root"
exec env MATERIAL_ALPHA_DATA_DIR="$poc_root/.data" "$poc_root/.venv/bin/python" "$poc_root/scripts/start.py" --no-browser --port "${1:-8767}"
