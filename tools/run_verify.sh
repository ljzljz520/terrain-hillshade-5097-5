#!/usr/bin/env bash
# run_verify.sh — 一键复算整条数值核验链：
#   1) 重新生成解析斜坡高程瓦片（确定性）
#   2) JS 语法检查（浏览器核心 + 应用控制器）
#   3) Python 独立复算（-I 隔离模式，只读瓦片）
#   4) Node 用画布同款 TerrainCore 实测
#   5) 双侧逐项比对
set -euo pipefail

cd "$(dirname "$0")/.."

echo "== [1/5] 生成瓦片 =="
python3 -I tools/build_tiles.py

echo "== [2/5] JS 语法检查 =="
node --check app/js/terrain-core.js
node --check app/js/app.js
node --check tools/serve.cjs
node --check tools/run_node_checks.cjs
node --check tools/e2e_browser.mjs 2>/dev/null || true

echo "== [3/5] Python 独立复算 =="
python3 -I tools/recompute_profile.py

echo "== [4/5] Node 画布同款核心实测 =="
node tools/run_node_checks.cjs

echo "== [5/5] 双侧比对 =="
python3 -I tools/compare_reports.py

echo
echo "ALL VERIFICATION PASSED — see verify/comparison.json"
