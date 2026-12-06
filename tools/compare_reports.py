#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
compare_reports.py — 比对独立 Python 复算报告与 Node（画布同款核心）实测报告。
输出 verify/comparison.json；任何关键项超差则退出码 1。

运行： python3 -I tools/compare_reports.py
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
V = ROOT / "verify"

SHADE_TOL = 1e-9      # 亮度（0..1）跨实现容差
Z_TOL_M = 1e-7        # 高程剖线（米）
SCALAR_TOL = 1e-8     # 角度/坡度/反差等标量
SEAM_TOL = 1e-10


def load(name):
    return json.loads((V / name).read_text(encoding="utf-8"))


def max_abs_diff(a, b):
    if len(a) != len(b):
        return None, len(a), len(b)
    m = 0.0
    for x, y in zip(a, b):
        d = abs(float(x) - float(y))
        if d > m:
            m = d
    return m, len(a), len(b)


def main() -> int:
    py = load("recompute_report.json")
    js = load("node_measure.json")
    items = []

    def record(name, ok, detail):
        items.append({"item": name, "pass": bool(ok), "detail": detail})
        print(f"  [{'PASS' if ok else 'FAIL'}] {name}  {detail if not ok else ''}")

    # 1) 亮度/高程剖线逐点比对
    common_profiles = [
        "P0-ridge-junction", "P1-snowline", "P0-independent-sun",
        "P0-canvas-edit-az205",
    ]
    for pid in common_profiles:
        pp = py["profiles"].get(pid)
        jp = js["profiles"].get(pid)
        if pp is None or jp is None:
            record(f"profile[{pid}] 两侧均存在", False,
                   {"python": pp is not None, "node": jp is not None})
            continue
        ds, ln1, ln2 = max_abs_diff(pp["shade"], jp["shade"])
        dz, _, _ = max_abs_diff(pp["z_m"], jp["z_m"])
        dd, _, _ = max_abs_diff(pp["dist_m"], jp["dist_m"])
        ok = (ds is not None and ds <= SHADE_TOL and dz <= Z_TOL_M and dd <= 1e-9
              and ln1 == ln2)
        record(f"profile[{pid}] 亮度剖线独立复算 vs 画布实测", ok,
               {"length": ln1, "maxAbsShadeDiff": ds, "maxAbsZDiffM": dz,
                "maxAbsDistDiff": dd, "shadeTol": SHADE_TOL})

    # 2) analytic 重算最大偏差（两侧各自 vs 存储瓦片）
    pa = py["checks"]["mainAnalyticReverify"]
    ja = js["checks"]["mainAnalyticReverify"]
    record("analytic 复核两侧结论一致且均通过",
           pa["pass"] and ja["pass"] and abs(pa["maxAbsDiffM"] - ja["maxAbsDiffM"]) < 1e-9,
           {"pythonMaxDiffM": pa["maxAbsDiffM"], "nodeMaxDiffM": ja["maxAbsDiffM"]})

    # 3) 主样例中心坡向
    pc = py["checks"]["mainCenterAspect"]
    jc = js["checks"]["mainCenterAspect"]
    record("主样例中心坡向/坡度两侧一致",
           abs(pc["aspectDeg"] - jc["aspectDeg"]) < SCALAR_TOL
           and abs(pc["slopeDeg"] - jc["slopeDeg"]) < SCALAR_TOL,
           {"python": [pc["aspectDeg"], pc["slopeDeg"]],
            "node": [jc["aspectDeg"], jc["slopeDeg"]]})

    # 4) 平面跨图三域坡向
    for tid in ("planar-cross-west", "planar-cross-east"):
        for domain in ("projected", "geographicCorrected", "geographicNaive"):
            p = py["checks"]["planarCross"][tid][domain]
            j = js["checks"]["planarCross"][tid][domain]
            ok = (abs(p["aspectDeg"] - j["aspectDeg"]) < SCALAR_TOL and
                  abs(p["slopeDeg"] - j["slopeDeg"]) < SCALAR_TOL)
            record(f"{tid} / {domain} 坡向坡度两侧一致", ok,
                   {"pythonAspect": p["aspectDeg"], "nodeAspect": j["aspectDeg"],
                    "pythonSlope": p["slopeDeg"], "nodeSlope": j["slopeDeg"]})
        pj = py["checks"]["planarCross"][tid]["projected"]
        record(f"{tid} 投影域坡向匹配解析 135°/12°（预期：坡向与解析坡度匹配）",
               abs(pj["aspectDeg"] - 135.0) < 1e-6 and abs(pj["slopeDeg"] - 12.0) < 1e-6,
               {"aspectDeg": pj["aspectDeg"], "slopeDeg": pj["slopeDeg"]})

    # 5) 纬度扫描
    ps = py["checks"]["latitudeSweep"]
    js_ = js["checks"]["latitudeSweep"]
    sweep_ok = True
    detail = []
    for pr, jr in zip(ps, js_):
        for mode in ("projected", "geographicCorrected", "geographicNaive"):
            da = abs(pr[mode]["aspectErrorDeg"] - jr[mode]["aspectErrorDeg"])
            ds = abs(pr[mode]["slopeErrorDeg"] - jr[mode]["slopeErrorDeg"])
            if da > SCALAR_TOL or ds > SCALAR_TOL:
                sweep_ok = False
            detail.append({"lat": pr["latDeg"], "mode": mode,
                           "pyErr": pr[mode]["aspectErrorDeg"],
                           "nodeErr": jr[mode]["aspectErrorDeg"], "diff": da})
    record("纬度扫描偏差表两侧一致（0/30/45/60° × 三域）", sweep_ok, detail)

    # 6) 拼缝
    pseam = py["checks"]["seamProbe"]
    jseam = js["checks"]["seamProbe"]
    seam_ok = (abs(pseam["edgeMaxAbsDelta"] - jseam["edgeMaxAbsDelta"]) < SEAM_TOL and
               abs(pseam["mosaicSeamMaxAbsDelta"] - jseam["mosaicSeamMaxAbsDelta"]) < SEAM_TOL and
               pseam["pass"] and jseam["pass"])
    record("拼缝照明抽测两侧一致且接缝左右亮度相同", seam_ok,
           {"python": {"edge": pseam["edgeMaxAbsDelta"],
                       "mosaic": pseam["mosaicSeamMaxAbsDelta"]},
            "node": {"edge": jseam["edgeMaxAbsDelta"],
                     "mosaic": jseam["mosaicSeamMaxAbsDelta"]}})
    # 接缝逐行左右亮度数组
    dl, _, n1 = max_abs_diff(py["checks"]["seamProbeArrays"]["leftShade"], jseam["leftShade"])
    record("接缝左缘逐行亮度数组两侧一致", dl is not None and dl <= SHADE_TOL,
           {"maxAbsDiff": dl, "length": n1})

    # 7) 采样规划关键标量
    psm = py["checks"]["sampling"]
    jsm = js["checks"]["sampling"]
    scalar_pairs = [
        ("coarse.ridgeResidualMaxM",
         psm["coarse"]["ridgeResidualMaxM"], jsm["coarse"]["ridgeResidualMaxM"]),
        ("full.ridgeResidualMaxM",
         psm["firstLostDetail"]["fullRidgeResidualMaxM"],
         jsm["firstLostDetail"]["fullRidgeResidualMaxM"]),
        ("sunCouplet.contrast",
         psm["sunCouplet"]["contrast"], jsm["sunCouplet"]["contrast"]),
        ("sunCouplet.minShade",
         psm["sunCouplet"]["minShade"], jsm["sunCouplet"]["minShade"]),
        ("sunCouplet.maxShade",
         psm["sunCouplet"]["maxShade"], jsm["sunCouplet"]["maxShade"]),
        ("sunCouplet.coarseContrast",
         psm["sunCouplet"]["coarseReconstructedContrast"],
         jsm["sunCouplet"]["coarseReconstructedContrast"]),
        ("junction.readability",
         psm["junctionCheck"]["readabilityFullPatchContrast"],
         jsm["junctionCheck"]["readabilityFullPatchContrast"]),
        ("junction.distanceToRidgeM",
         psm["junctionCheck"]["distanceToRidgeM"],
         jsm["junctionCheck"]["distanceToRidgeM"]),
    ]
    samp_ok = True
    sd = []
    for name, a, b in scalar_pairs:
        d = abs(float(a) - float(b))
        if d > SCALAR_TOL:
            samp_ok = False
        sd.append({"metric": name, "python": a, "node": b, "diff": d})
    record("采样加密规划标量两侧一致", samp_ok, sd)
    record("两证人核对结论：唯一加密补丁落在山脊×路口同址",
           psm["decision"]["witnessesAgree"] and jsm["decision"]["witnessesAgree"]
           and psm["decision"]["allocate"] == "one-patch",
           {"python": psm["decision"], "node": jsm["decision"]})

    overall = all(i["pass"] for i in items) and py["allPass"] and js["allPass"]
    comparison = {
        "tool": "tools/compare_reports.py",
        "tolerances": {"shade": SHADE_TOL, "zM": Z_TOL_M, "scalar": SCALAR_TOL,
                       "seam": SEAM_TOL},
        "overallPass": overall,
        "itemCount": len(items),
        "passedCount": sum(1 for i in items if i["pass"]),
        "items": items,
        "summary": {
            "profileP0MaxAbsShadeDiff": items[0]["detail"]["maxAbsShadeDiff"] if items else None,
            "pythonAllPass": py["allPass"], "nodeAllPass": js["allPass"],
        },
    }
    (V / "comparison.json").write_text(
        json.dumps(comparison, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"\n[compare] {comparison['passedCount']}/{comparison['itemCount']} 项一致；"
          f"overallPass={overall}")
    print(f"[compare] wrote verify/comparison.json")
    return 0 if overall else 1


if __name__ == "__main__":
    sys.exit(main())
