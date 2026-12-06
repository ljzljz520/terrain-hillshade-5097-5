#!/usr/bin/env bash
# run_verify.sh — 一键复算整条数值核验链：
#   1) 重新生成解析斜坡高程瓦片（确定性）
#   2) JS 语法检查（浏览器核心 + 分面核心/交付台 + 全部核验工具）
#   3) Python 独立复算（-I 隔离模式，只读瓦片）
#   4) Node 用画布同款 TerrainCore 实测
#   5) 双侧逐项比对
#   6) 构建「山地影线的出版分面」成件包 + 纸图样张 + 交接清单
#   7) 出版分面 23 项回读/哈希/短语核验
#   8) 折口吃图专项（11 项 + 双负对照 + 可回读件）
#   9) 制图编辑亲自领取（20 项哈希链/出处核验，签发回执）
# 浏览器端到端（含 Puppeteer/Chrome）请单独运行：npm run e2e-facet
set -euo pipefail

cd "$(dirname "$0")/.."

echo "== [1/9] 生成瓦片 =="
python3 -I tools/build_tiles.py

echo "== [2/9] JS 语法检查 =="
node --check app/js/terrain-core.js
node --check app/js/facet-core.js
node --check app/js/facet-desk.js
node --check app/js/app.js
node --check tools/serve.cjs
node --check tools/run_node_checks.cjs
node --check tools/facet_png.cjs
node --check tools/facet_proof_svg.cjs
node --check tools/build_facets.cjs
node --check tools/run_facet_checks.cjs
node --check tools/fold_bite_check.cjs
node --check tools/editor_claim.cjs
node --check tools/e2e_browser.mjs 2>/dev/null || true
node --check tools/e2e_facet.mjs 2>/dev/null || true

echo "== [3/9] Python 独立复算 =="
python3 -I tools/recompute_profile.py

echo "== [4/9] Node 画布同款核心实测 =="
node tools/run_node_checks.cjs

echo "== [5/9] 双侧比对 =="
python3 -I tools/compare_reports.py

echo "== [6/9] 构建出版分面成件（输入状态 -> 成件状态 + 纸图样张） =="
node tools/build_facets.cjs

echo "== [7/9] 出版分面回读/哈希/门控核验 =="
node tools/run_facet_checks.cjs

echo "== [8/9] 折口吃图专项 + 反向复核 =="
node tools/fold_bite_check.cjs

echo "== [9/9] 制图编辑领取 + 出处哈希链对账 =="
node tools/editor_claim.cjs

echo
echo "ALL VERIFICATION PASSED — see verify/comparison.json, verify/facet_report.json,"
echo "verify/fold-bite-report.json, verify/editor-claim.json and deliver/editor-claim-receipt.json"
