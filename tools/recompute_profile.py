#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
recompute_profile.py — 亮度剖线的“独立复算”。

与 app/js/terrain-core.js 不共享任何代码：本脚本直接读取 tiles/*.tile.json
里存储的高程矩阵，用 Python 标准库独立实现梯度 / 晕渲 / 双线性剖线采样，
输出 verify/recompute_report.json，供 tools/compare_reports.py 与
Node 侧（run_node_checks.cjs，走画布同款 JS 核心）逐项比对。

按隔离模式运行：  python3 -I tools/recompute_profile.py
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TILE_DIR = ROOT / "tiles"
VERIFY_DIR = ROOT / "verify"
R_M = 6371008.8
DEG = math.pi / 180.0


# ------------------------------------------------------------ 独立实现

def load_tile(name: str) -> dict:
    return json.loads((TILE_DIR / name).read_text(encoding="utf-8"))


def clamp(v: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return lo if v < lo else hi if v > hi else v


def gradient_at(z, nx, ny, dx, dy, i, j):
    if i == 0:
        gx = (z[j][1] - z[j][0]) / dx
    elif i == nx - 1:
        gx = (z[j][nx - 1] - z[j][nx - 2]) / dx
    else:
        gx = (z[j][i + 1] - z[j][i - 1]) / (2.0 * dx)

    if j == 0:
        gy = (z[0][i] - z[1][i]) / dy
    elif j == ny - 1:
        gy = (z[ny - 2][i] - z[ny - 1][i]) / dy
    else:
        gy = (z[j - 1][i] - z[j + 1][i]) / (2.0 * dy)
    return gx, gy


def shade_value(gx, gy, light, z_exag=1.0):
    A = light["azimuthDeg"] * DEG
    al = light["altitudeDeg"] * DEG
    gxe, gye = gx * z_exag, gy * z_exag
    sa, ca = math.sin(al), math.cos(al)
    sA, cA = math.sin(A), math.cos(A)
    I = (sa - ca * (gxe * sA + gye * cA)) / math.sqrt(1.0 + gxe * gxe + gye * gye)
    return clamp(I)


def shade_grid(tile, light, z_exag=1.0):
    g = tile["grid"]
    z = tile["elevation"]
    nx, ny, dx, dy = g["nx"], g["ny"], g["dx_m"], g["dy_m"]
    out = [0.0] * (nx * ny)
    for j in range(ny):
        for i in range(nx):
            gx, gy = gradient_at(z, nx, ny, dx, dy, i, j)
            out[j * nx + i] = shade_value(gx, gy, light, z_exag)
    return out


def bilinear_nested(z, nx, ny, fi, fj):
    fi = clamp(fi, 0.0, nx - 1.0)
    fj = clamp(fj, 0.0, ny - 1.0)
    i0 = math.floor(fi)
    j0 = math.floor(fj)
    i1 = min(i0 + 1, nx - 1)
    j1 = min(j0 + 1, ny - 1)
    wi, wj = fi - i0, fj - j0
    v00, v10 = z[j0][i0], z[j0][i1]
    v01, v11 = z[j1][i0], z[j1][i1]
    return ((v00 * (1 - wi) + v10 * wi) * (1 - wj)
            + (v01 * (1 - wi) + v11 * wi) * wj)


def bilinear_flat(flat, nx, ny, fi, fj):
    fi = clamp(fi, 0.0, nx - 1.0)
    fj = clamp(fj, 0.0, ny - 1.0)
    i0 = math.floor(fi)
    j0 = math.floor(fj)
    i1 = min(i0 + 1, nx - 1)
    j1 = min(j0 + 1, ny - 1)
    wi, wj = fi - i0, fj - j0
    v00 = flat[j0 * nx + i0]
    v10 = flat[j0 * nx + i1]
    v01 = flat[j1 * nx + i0]
    v11 = flat[j1 * nx + i1]
    return ((v00 * (1 - wi) + v10 * wi) * (1 - wj)
            + (v01 * (1 - wi) + v11 * wi) * wj)


def build_profile(tile, transect, light, z_exag=1.0):
    g = tile["grid"]
    n = transect["sampleCount"]
    (i0, j0), (i1, j1) = transect["pointsIndex"]
    sh = shade_grid(tile, light, z_exag)
    length = math.hypot((i1 - i0) * g["dx_m"], (j1 - j0) * g["dy_m"])
    dist, zs, ss, fis, fjs = [], [], [], [], []
    for k in range(n):
        t = 0.0 if n == 1 else k / (n - 1)
        fi = i0 + (i1 - i0) * t
        fj = j0 + (j1 - j0) * t
        dist.append(t * length)
        fis.append(fi)
        fjs.append(fj)
        zs.append(bilinear_nested(tile["elevation"], g["nx"], g["ny"], fi, fj))
        ss.append(bilinear_flat(sh, g["nx"], g["ny"], fi, fj))
    return {"transectId": transect["id"], "sampleCount": n, "lengthM": length,
            "dist_m": dist, "z_m": zs, "shade": ss, "fi": fis, "fj": fjs,
            "stats": {"shadeMin": min(ss), "shadeMax": max(ss),
                      "shadeMean": sum(ss) / len(ss),
                      "zMinM": min(zs), "zMaxM": max(zs)}}


def aspect_slope(gx, gy):
    r = math.hypot(gx, gy)
    slope = math.degrees(math.atan(r))
    aspect = math.degrees(math.atan2(-gx, -gy)) % 360.0
    return aspect, slope


def check_aspect(tile, domain, lat=None):
    g = tile["grid"]
    crs = tile["crs"]
    if domain == "projected":
        dx, dy = g["dx_m"], g["dy_m"]
    elif domain == "geographic-corrected":
        la = math.radians(lat if lat is not None else crs["latRef_deg"])
        dx = R_M * math.cos(la) * math.radians(crs["dlon_deg"])
        dy = R_M * math.radians(crs["dlat_deg"])
    else:
        dx, dy = crs["dlon_deg"], crs["dlat_deg"]
    i, j = g["nx"] // 2, g["ny"] // 2
    gx, gy = gradient_at(tile["elevation"], g["nx"], g["ny"], dx, dy, i, j)
    a, s = aspect_slope(gx, gy)
    return {"domain": domain, "aspectDeg": a, "slopeDeg": s,
            "cellIndex": [i, j], "gx": gx, "gy": gy}


def aspect_error(a, expected):
    return abs((a - expected + 540.0) % 360.0 - 180.0)


def latitude_sweep(expected_a=135.0, expected_s=12.0, lats=(0, 30, 45, 60)):
    dx = dy = 20.0
    nx = ny = 48
    z0 = 1200.0
    A = math.radians(expected_a)
    s = math.radians(expected_s)
    out = []
    for lat in lats:
        dlon = math.degrees(dx / (R_M * math.cos(math.radians(lat))))
        dlat = math.degrees(dy / R_M)
        z = []
        for j in range(ny):
            Y = (ny - 1 - j) * dy
            row = []
            for i in range(nx):
                X = i * dx
                row.append(z0 - math.tan(s) * (X * math.sin(A) + Y * math.cos(A)))
            z.append(row)
        fake = {"grid": {"nx": nx, "ny": ny, "dx_m": dx, "dy_m": dy},
                "crs": {"R_m": R_M, "latRef_deg": lat,
                        "dlon_deg": dlon, "dlat_deg": dlat},
                "elevation": z}
        p = check_aspect(fake, "projected")
        c = check_aspect(fake, "geographic-corrected", lat)
        n = check_aspect(fake, "geographic")
        out.append({"latDeg": lat, "dlonDeg": dlon, "dlatDeg": dlat,
                    "projected": {"aspectDeg": p["aspectDeg"], "slopeDeg": p["slopeDeg"],
                                  "aspectErrorDeg": aspect_error(p["aspectDeg"], expected_a),
                                  "slopeErrorDeg": abs(p["slopeDeg"] - expected_s)},
                    "geographicCorrected": {"aspectDeg": c["aspectDeg"],
                                            "slopeDeg": c["slopeDeg"],
                                            "aspectErrorDeg": aspect_error(c["aspectDeg"], expected_a),
                                            "slopeErrorDeg": abs(c["slopeDeg"] - expected_s)},
                    "geographicNaive": {"aspectDeg": n["aspectDeg"],
                                        "slopeDeg": n["slopeDeg"],
                                        "aspectErrorDeg": aspect_error(n["aspectDeg"], expected_a),
                                        "slopeErrorDeg": abs(n["slopeDeg"] - expected_s)}})
    return out


def evaluate_analytic(tile):
    a = tile["analytic"]
    g = tile["grid"]
    pl = a["plane"]
    A = math.radians(pl["aspectDeg"])
    tan_s = math.tan(math.radians(pl["slopeDeg"]))
    ridges = a.get("ridges", [])
    out = []
    for j in range(g["ny"]):
        y_base = g.get("originSouthY_m", 0.0) + (g["ny"] - 1 - j) * g["dy_m"]
        row = []
        for i in range(g["nx"]):
            X = g.get("originX_m", 0.0) + i * g["dx_m"]
            Y = y_base
            zv = pl["zAtOrigin_m"] - tan_s * (X * math.sin(A) + Y * math.cos(A))
            for r in ridges:
                d = abs(X - r["at_m"]) if r["axis"] == "north-south" else abs(Y - r["at_m"])
                if d < r["widthM"]:
                    zv += r["amplitude_m"] * (1.0 - d / r["widthM"])
            row.append(zv)
        out.append(row)
    return out


def plane_only(tile):
    a = tile["analytic"]
    g = tile["grid"]
    pl = a["plane"]
    A = math.radians(pl["aspectDeg"])
    tan_s = math.tan(math.radians(pl["slopeDeg"]))
    out = []
    for j in range(g["ny"]):
        Y = g.get("originSouthY_m", 0.0) + (g["ny"] - 1 - j) * g["dy_m"]
        row = []
        for i in range(g["nx"]):
            X = g.get("originX_m", 0.0) + i * g["dx_m"]
            row.append(pl["zAtOrigin_m"] - tan_s * (X * math.sin(A) + Y * math.cos(A)))
        out.append(row)
    return out


def seam_probe(west, east, light):
    sw = shade_grid(west, light)
    se = shade_grid(east, light)
    ny = west["grid"]["ny"]
    wnx, enx = west["grid"]["nx"], east["grid"]["nx"]
    left, right, rows = [], [], []
    max_d, sum_d = 0.0, 0.0
    for j in range(ny):
        l = sw[j * wnx + (wnx - 1)]
        r = se[j * enx + 0]
        d = abs(l - r)
        left.append(l)
        right.append(r)
        rows.append({"row": j, "leftShade": l, "rightShade": r, "delta": d})
        max_d = max(max_d, d)
        sum_d += d
    # 拼回马赛克
    nx = wnx + enx
    mosaic_z = []
    for j in range(ny):
        mosaic_z.append(west["elevation"][j] + east["elevation"][j])
    mg = {"nx": nx, "ny": ny, "dx_m": west["grid"]["dx_m"], "dy_m": west["grid"]["dy_m"]}
    mtile = {"grid": mg, "elevation": mosaic_z}
    sm = shade_grid(mtile, light)
    max_m = 0.0
    for j in range(ny):
        ml = sm[j * nx + (wnx - 1)]
        mr = sm[j * nx + wnx]
        max_m = max(max_m, abs(ml - mr))
    return {"edgeMaxAbsDelta": max_d, "edgeMeanAbsDelta": sum_d / ny,
            "mosaicSeamMaxAbsDelta": max_m, "leftShade": left, "rightShade": right,
            "rows": rows, "pass": max_d < 1e-10 and max_m < 1e-10}


def sampling_plan(tile):
    sp = tile["sampling"]
    sun = tile["lighting"]["independentCheckSun"]
    z = tile["elevation"]
    g = tile["grid"]
    sc, phc = sp["coarseStride"], sp["coarsePhaseCol"]
    phr = sp["coarsePhaseRow"]
    cols = list(range(phc, g["nx"], sc))
    rows = list(range(phr, g["ny"], sc))
    coarse_z = [[z[rj][ci] for ci in cols] for rj in rows]
    coarse = {"grid": {"nx": len(cols), "ny": len(rows),
                       "dx_m": sc * g["dx_m"], "dy_m": sc * g["dy_m"]},
              "elevation": coarse_z}
    plane = plane_only(tile)
    coarse_res = max(abs(z[rj][ci] - plane[rj][ci]) for rj in rows for ci in cols)
    full_res, full_at = 0.0, None
    for j in range(g["ny"]):
        for i in range(g["nx"]):
            d = abs(z[j][i] - plane[j][i])
            if d > full_res:
                full_res, full_at = d, [i, j]
    full_sun = shade_grid(tile, sun)
    ridge_col = tile["features"]["ridgeFeature"]["crestCol"]
    junction_obj = tile["features"]["junctions"][0]
    junction = junction_obj["atIndex"]
    win = 6
    lo, hi = max(0, ridge_col - win), min(g["nx"] - 1, ridge_col + win)
    profile = [{"col": ci, "shadeAtJunctionRow": full_sun[junction[1] * g["nx"] + ci]}
               for ci in range(lo, hi + 1)]
    vals = [p["shadeAtJunctionRow"] for p in profile]
    coup_min, coup_max = min(vals), max(vals)
    max_step = max(abs(full_sun[junction[1] * g["nx"] + c + 1]
                       - full_sun[junction[1] * g["nx"] + c]) for c in range(lo, hi))
    coarse_sun = shade_grid(coarse, sun)
    nearest_row = min(rows, key=lambda rj: abs(rj - junction[1]))
    crj = rows.index(nearest_row)
    near_cols = [ci for ci in cols if abs(ci - ridge_col) <= sc * 2]
    c_vals = [coarse_sun[crj * len(cols) + cols.index(ci)] for ci in near_cols]
    coarse_contrast = max(c_vals) - min(c_vals)
    cb, rb = sp["patchColBounds"], sp["patchRowBounds"]
    local = [full_sun[rj * g["nx"] + ci] for rj in range(rb[0], rb[1] + 1)
             for ci in range(cb[0], cb[1] + 1)]
    readability = max(local) - min(local)
    ridge_to_j = abs(ridge_col - junction[0]) * g["dx_m"]
    budget = (cb[1] - cb[0] + 1) * (rb[1] - rb[0] + 1)
    agree = (full_at[0] == junction[0] and ridge_to_j == 0.0
             and cb[0] <= junction[0] <= cb[1] and rb[0] <= junction[1] <= rb[1]
             and (coup_max - coup_min) > 0.5 and coarse_res == 0.0
             and budget <= sp["totalExtraBudgetSamples"])
    return {
        "budgetExtraSamples": sp["totalExtraBudgetSamples"],
        "patchSampleCount": budget,
        "coarse": {"sampleCount": len(cols) * len(rows),
                   "ridgeResidualMaxM": coarse_res,
                   "nearestRowToJunction": nearest_row,
                   "nearColsAroundRidge": near_cols,
                   "sunContrastAroundRidge": coarse_contrast},
        "firstLostDetail": {"fullRidgeResidualMaxM": full_res,
                            "fullRidgePeakAtIndex": full_at,
                            "fullRidgePeakCol": full_at[0]},
        "independentSun": sun,
        "sunCouplet": {"windowCols": [lo, hi], "profile": profile,
                       "minShade": coup_min, "maxShade": coup_max,
                       "contrast": coup_max - coup_min,
                       "maxShadeStep": max_step,
                       "coarseReconstructedContrast": coarse_contrast},
        "junctionCheck": {"junctionId": junction_obj["id"], "atIndex": junction,
                          "ridgeCrestCol": ridge_col, "distanceToRidgeM": ridge_to_j,
                          "readabilityFullPatchContrast": readability},
        "decision": {"targetIndex": sp["patchCenterIndex"],
                     "allocate": "one-patch" if budget <= sp["totalExtraBudgetSamples"] else "none",
                     "witnessesAgree": agree},
    }


def main() -> int:
    VERIFY_DIR.mkdir(parents=True, exist_ok=True)
    sample = load_tile("sample-main-ridge-snowpath.tile.json")
    seam_w = load_tile("seam-slope-west.tile.json")
    seam_e = load_tile("seam-slope-east.tile.json")
    pc_w = load_tile("planar-cross-west.tile.json")
    pc_e = load_tile("planar-cross-east.tile.json")

    default_light = sample["lighting"]["canvasDefault"]
    sun_check = sample["lighting"]["independentCheckSun"]

    profiles = {}
    for tr in sample["transects"]:
        light = default_light
        profiles[tr["id"]] = build_profile(sample, tr, light)
    profiles["P0-independent-sun"] = build_profile(
        sample, sample["transects"][0], sun_check)
    # 画布交互复核用：方位 205°（e2e 浏览器调整后的同一编辑状态）
    profiles["P0-canvas-edit-az205"] = build_profile(
        sample, sample["transects"][0],
        {"azimuthDeg": 205.0, "altitudeDeg": 35.0, "zExaggeration": 1.0})

    # 瓦片解析复核（第三种实现：本脚本独立重算 analytic）
    re_eval = evaluate_analytic(sample)
    max_diff = 0.0
    max_at = None
    for j in range(sample["grid"]["ny"]):
        for i in range(sample["grid"]["nx"]):
            d = abs(sample["elevation"][j][i] - re_eval[j][i])
            if d > max_diff:
                max_diff, max_at = d, [i, j]

    center_aspect = check_aspect(sample, "projected")
    planar = {}
    for tid, tile in (("planar-cross-west", pc_w), ("planar-cross-east", pc_e)):
        planar[tid] = {
            "projected": check_aspect(tile, "projected"),
            "geographicCorrected": check_aspect(tile, "geographic-corrected"),
            "geographicNaive": check_aspect(tile, "geographic"),
        }
    sweep = latitude_sweep()
    seam = seam_probe(seam_w, seam_e, seam_w["lighting"]["seamProbe"])
    sampling = sampling_plan(sample)

    assertions = []

    def add(name, ok, detail):
        assertions.append({"name": name, "pass": bool(ok), "detail": detail})

    p0 = profiles["P0-ridge-junction"]
    k_ridge = 144  # fi = 8 + k*0.5；k=144 -> fi=80
    expected_z_ridge = 2150.0 - math.tan(math.radians(16.0)) * (119 - 60) * 20.0 + 60.0
    add("P0 样点数与长度", p0["sampleCount"] == 289 and abs(p0["lengthM"] - 2880.0) < 1e-9,
        {"sampleCount": p0["sampleCount"], "lengthM": p0["lengthM"]})
    add("P0 脊点原始高程=解析平面+60m 脊增量",
        abs(p0["z_m"][k_ridge] - expected_z_ridge) < 1e-6,
        {"k": k_ridge, "measuredZ": p0["z_m"][k_ridge], "expectedZ": expected_z_ridge})
    add("主样例中心格坡向=解析 0°（实际米间距）",
        aspect_error(center_aspect["aspectDeg"], 0.0) < 1e-6 and abs(center_aspect["slopeDeg"] - 16.0) < 1e-6,
        center_aspect)
    add("主瓦片 analytic 重算与存储高程一致", max_diff < 1e-6,
        {"maxAbsDiffM": max_diff, "maxAtIndex": max_at})

    exp_phrase = pc_w["verification"]["expectedPhrase"]
    for tid, r in planar.items():
        ok = (aspect_error(r["projected"]["aspectDeg"], 135.0) < 1e-6
              and abs(r["projected"]["slopeDeg"] - 12.0) < 1e-6
              and aspect_error(r["geographicCorrected"]["aspectDeg"], 135.0) < 1e-6)
        add(f"{tid} 坡向与解析坡度匹配（{exp_phrase}）", ok,
            {"expectedPhrase": exp_phrase, "projected": r["projected"],
             "geographicCorrected": r["geographicCorrected"],
             "geographicNaive": r["geographicNaive"]})
    naive45 = sweep[2]["geographicNaive"]["aspectErrorDeg"]
    add("45°N 朴素地理域坡向偏差约 9.7°（证明必须重算方向尺度）",
        8.0 < naive45 < 11.0, {"naiveAspectErrorDegAt45": naive45})
    sweep_ok = all(row["projected"]["aspectErrorDeg"] < 1e-6 and
                   row["geographicCorrected"]["aspectErrorDeg"] < 1e-6 for row in sweep)
    add("纬度扫描：投影域/纬度校正地理域在 0..60° 均匹配解析坡向", sweep_ok,
        [{"lat": r["latDeg"],
          "projErr": r["projected"]["aspectErrorDeg"],
          "corrErr": r["geographicCorrected"]["aspectErrorDeg"],
          "naiveErr": r["geographicNaive"]["aspectErrorDeg"]} for r in sweep])
    add("拼缝左右同朝向照明一致（边缘列 + 跨缝马赛克）", seam["pass"],
        {"edgeMaxAbsDelta": seam["edgeMaxAbsDelta"],
         "mosaicSeamMaxAbsDelta": seam["mosaicSeamMaxAbsDelta"]})
    add("采样规划：粗采样完全丢失单像素脊（残差0），独立日照偶极显著，两证人同址",
        sampling["coarse"]["ridgeResidualMaxM"] == 0.0
        and sampling["decision"]["witnessesAgree"]
        and sampling["sunCouplet"]["contrast"] > 0.5
        and sampling["patchSampleCount"] == 49,
        {"coarseResidual": sampling["coarse"]["ridgeResidualMaxM"],
         "fullResidual": sampling["firstLostDetail"]["fullRidgeResidualMaxM"],
         "coupletContrast": sampling["sunCouplet"]["contrast"],
         "coarseContrast": sampling["sunCouplet"]["coarseReconstructedContrast"],
         "witnessesAgree": sampling["decision"]["witnessesAgree"]})

    report = {
        "tool": "tools/recompute_profile.py",
        "method": "independent-stdlib-recompute; reads stored tile elevation only",
        "lightingModel": "I=(sin a - cos a*(gx sin A + gy cos A))/sqrt(1+gx^2+gy^2), clipped [0,1]",
        "profiles": profiles,
        "checks": {
            "mainAnalyticReverify": {"maxAbsDiffM": max_diff, "maxAtIndex": max_at,
                                     "pass": max_diff < 1e-6},
            "mainCenterAspect": center_aspect,
            "planarCross": planar,
            "latitudeSweep": sweep,
            "seamProbe": {k: v for k, v in seam.items() if k not in ("rows", "leftShade", "rightShade")},
            "seamProbeArrays": {"leftShade": seam["leftShade"], "rightShade": seam["rightShade"]},
            "sampling": sampling,
        },
        "assertions": assertions,
        "allPass": all(a["pass"] for a in assertions),
    }
    out = VERIFY_DIR / "recompute_report.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(f"[python] wrote {out.relative_to(ROOT)}")
    for a in assertions:
        print(f"  [{'PASS' if a['pass'] else 'FAIL'}] {a['name']}")
    p0s = profiles["P0-ridge-junction"]
    print(f"  P0 shade: min={p0s['stats']['shadeMin']:.6f} "
          f"max={p0s['stats']['shadeMax']:.6f} mean={p0s['stats']['shadeMean']:.6f}")
    print(f"  P0 ridge z[k=144]={p0s['z_m'][144]:.6f} expected={expected_z_ridge:.6f}")
    print(f"  planar projected aspect west={planar['planar-cross-west']['projected']['aspectDeg']:.9f} "
          f"east={planar['planar-cross-east']['projected']['aspectDeg']:.9f} (expect 135)")
    print(f"  seam edgeMaxDelta={seam['edgeMaxAbsDelta']:.3e} "
          f"mosaicMaxDelta={seam['mosaicSeamMaxAbsDelta']:.3e}")
    print(f"  sampling couplet contrast full={sampling['sunCouplet']['contrast']:.6f} "
          f"coarse={sampling['sunCouplet']['coarseReconstructedContrast']:.3e}")
    return 0 if report["allPass"] else 1


if __name__ == "__main__":
    sys.exit(main())
