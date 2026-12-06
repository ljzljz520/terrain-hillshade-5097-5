#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_tiles.py — 生成“解析斜坡高程瓦片”样例集（仅用 Python 标准库）。

所有瓦片的高程都由声明式解析输入（analytic 块）逐格求值得到；
同一个解析平面同时服务于：
  1) sample-main            同一坡：雪线底图 / 阴面小路底图 / 恰好 1 像素宽的山脊
  2) seam-west/east         拼缝斜坡：同一解析斜坡分两次生成（两个 frame）再拼回
  3) planar-cross-west/east 平面斜坡横跨两幅图（坡向 = 135°，坡度 = 12°，纬度 45°）

用法（读取/生成均在 /workspace 下）：
    python3 -I tools/build_tiles.py
"""
from __future__ import annotations

import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TILE_DIR = ROOT / "tiles"

R_M = 6371008.8  # 地球平均半径（米），方向尺度重算用


# ---------------------------------------------------------------- 解析求值

def plane_z(spec: dict, x: float, y: float) -> float:
    """解析平面：z = z0 - tan(slope) * (x*sin(aspect) + y*cos(aspect))。

    aspect 为下坡方位角（正北=0，顺时针），x 向东米、y 向北米（ENU）。
    """
    plane = spec["plane"]
    a = math.radians(plane["aspectDeg"])
    s = math.radians(plane["slopeDeg"])
    z0 = plane["zAtOrigin_m"]
    return z0 - math.tan(s) * (x * math.sin(a) + y * math.cos(a))


def ridge_delta(spec: dict, x: float, y: float) -> float:
    """一维三角形窄脊：半宽 widthM；在脊线处取振幅，到 ±widthM 处降为 0。

    主样例 ridge.widthM == grid.dx_m，因此只有脊线所在的那一格中心拿到
    完整增量 —— 原生瓦片上山脊恰好一个像素宽。
    """
    total = 0.0
    for r in spec.get("ridges", []):
        at = r["at_m"]
        width = r["widthM"]
        d = abs(x - at) if r["axis"] == "north-south" else abs(y - at)
        if d < width:  # d == width 时增量为 0，边界格不留残量
            total += r["amplitude_m"] * (1.0 - d / width)
    return total


def eval_cell(spec: dict, g: dict, i: int, j: int) -> float:
    x = g["originX_m"] + i * g["dx_m"]
    y = g["originSouthY_m"] + (g["ny"] - 1 - j) * g["dy_m"]
    return plane_z(spec, x, y) + ridge_delta(spec, x, y)


def evaluate_grid(spec: dict, g: dict) -> list[list[float]]:
    return [[eval_cell(spec, g, i, j) for i in range(g["nx"])]
            for j in range(g["ny"])]


def geo_spacings(dx_m: float, dy_m: float, lat_deg: float) -> tuple[float, float]:
    """由实际米间距反推经纬度步长（纬度变化时方向尺度据此重算）。"""
    lat = math.radians(lat_deg)
    dlon = math.degrees(dx_m / (R_M * math.cos(lat)))
    dlat = math.degrees(dy_m / R_M)
    return dlon, dlat


# ---------------------------------------------------------------- 瓦片组装

def base_tile(tile_id: str, name: str, title: str, description: str,
              nx: int, ny: int, dx: float, dy: float,
              lat_ref: float, lon0: float, lat_north: float,
              origin_x: float, origin_south_y: float,
              analytic: dict, extra: dict | None = None) -> dict:
    dlon, dlat = geo_spacings(dx, dy, lat_ref)
    grid = {
        "nx": nx, "ny": ny,
        "dx_m": dx, "dy_m": dy,
        "originX_m": origin_x,
        "originSouthY_m": origin_south_y,
        "rowOrder": "north-to-south",
        "cellMeaning": "cell-center",
    }
    crs = {
        "domain": "geographic-equirectangular",
        "epsg": 4326,
        "R_m": R_M,
        "latRef_deg": lat_ref,
        "originLon_deg": lon0,
        "originLatNorth_deg": lat_north,
        "dlon_deg": dlon,
        "dlat_deg": dlat,
        "scaleRule": "dx_m = R_m*cos(lat)*dlon_rad ; dy_m = R_m*dlat_rad",
    }
    tile = {
        "format": "analytic-slope-elevation-tile",
        "formatVersion": 1,
        "id": tile_id,
        "name": name,
        "title": title,
        "description": description,
        "crs": crs,
        "grid": grid,
        "units": {"elevation": "m", "horizontal": "m", "angles": "degrees"},
        "analytic": analytic,
        "elevation": evaluate_grid(analytic, grid),
        "provenance": {
            "generator": "tools/build_tiles.py",
            "specVersion": "1.0",
            "inputId": analytic.get("inputId", tile_id),
            "generation": "analytic-evaluation",
        },
    }
    if extra:
        tile.update(extra)
    return tile


def write_tile(tile: dict, filename: str) -> Path:
    """紧凑写出 elevation 二维数组（每行一条），其余结构缩进 2。"""
    TILE_DIR.mkdir(parents=True, exist_ok=True)
    path = TILE_DIR / filename
    parts: list[str] = ["{"]
    items = [(k, v) for k, v in tile.items()]
    for idx, (key, value) in enumerate(items):
        comma = "," if idx < len(items) - 1 else ""
        if key == "elevation":
            parts.append(f'  "{key}": [')
            rows = []
            for row in value:
                rows.append("    [" + ", ".join(repr(float(v)) for v in row) + "]")
            parts.append(",\n".join(rows))
            parts.append("  ]" + comma)
        else:
            rendered = json.dumps(value, ensure_ascii=False, indent=2)
            rendered = "\n".join(("  " + line if line else line)
                                 for line in rendered.splitlines())
            parts.append(f'  "{key}": {rendered}{comma}')
    parts.append("}")
    path.write_text("\n".join(parts) + "\n", encoding="utf-8")
    return path


# ---------------------------------------------------------------- 主样例

def build_main_sample() -> dict:
    nx, ny, dx, dy = 160, 120, 20.0, 20.0
    lat_ref = 30.0
    lon0, lat_north = 100.0, 30.0

    plane = {
        "inputId": "main-sample-input-v1",
        "frame": "metric-enu-global",
        "plane": {
            "zAtOrigin_m": 2150.0,
            "aspectDeg": 0.0,      # 正北下坡 -> 北半球南向日照下为阴坡
            "slopeDeg": 16.0,
        },
        "ridges": [
            {
                "id": "ridge-spur-one-pixel",
                "axis": "north-south",
                "at_m": 80 * dx,      # 全局 X=1600，恰为第 80 列中心
                "widthM": dx,         # 半宽 = 一个格距 -> 仅第 80 列拿到增量
                "amplitude_m": 60.0,
                "shape": "triangle",
                "note": "原生分辨率下山脊脊线只有一个像素宽；步长 4 且相位 1 的粗采样会整列错过。",
            }
        ],
    }

    snow_z = 1900.0
    tan16 = math.tan(math.radians(16.0))
    y_snow = (2150.0 - snow_z) / tan16          # 雪线（解析平面等高线）的全局 Y
    j_snow = (ny - 1) - y_snow / dy             # 换算为行索引（北->南）

    path_trail = [
        [4, 70], [18, 66], [34, 63], [50, 61], [64, 60.5],
        [80, 60], [96, 59.2], [112, 57.8], [128, 56.2],
        [144, 54.5], [156, 53],
    ]
    ridge_trail = [[80, 60], [80, 52], [80, 44], [80, 36], [80, 28], [80, 20]]
    junction = {"id": "J-ridge-trail", "atIndex": [80, 60],
                "links": ["shade-trail", "ridge-trail"],
                "note": "等高线小路与山脊支路的可读路口，与单像素山脊同址。"}

    extra = {
        "kind": "analytic-sample",
        "title": "同一坡 · 雪线底图与阴面小路底图（含单像素山脊）",
        "features": {
            "snowline": {
                "id": "snowline-1900",
                "elevation_m": snow_z,
                "polylineIndex": [[0, round(j_snow, 6)], [nx - 1, round(j_snow, 6)]],
                "derivedFrom": "analytic-plane-contour",
                "style": {"color": "#eaf6ff", "halo": "#0b3a66", "widthPx": 2.5,
                          "label": "雪线 1900 m"},
            },
            "paths": [
                {"id": "shade-trail", "name": "阴面小路（等高线步道）",
                 "kind": "contour-trail", "pointsIndex": path_trail,
                 "style": {"color": "#f59e0b", "halo": "#3f2408", "widthPx": 2.4,
                           "dash": [7, 4]}},
                {"id": "ridge-trail", "name": "山脊支路",
                 "kind": "ridge-trail", "pointsIndex": ridge_trail,
                 "style": {"color": "#fbbf24", "halo": "#3f2408", "widthPx": 2.0,
                           "dash": [5, 4]}},
            ],
            "junctions": [junction],
            "ridgeFeature": {
                "id": "ridge-spur-one-pixel",
                "crestCol": 80, "widthCells": 1,
                "lineIndex": [[80, 0], [80, ny - 1]],
            },
        },
        "transects": [
            {
                "id": "P0-ridge-junction",
                "name": "P0 山脊×路口亮度剖线（原位置）",
                "pointsIndex": [[8, 60], [152, 60]],
                "sampleCount": 289,
                "sampleStepM": 10.0,
                "expectedLengthM": 2880.0,
                "markers": [
                    {"atIndex": [80, 60], "label": "单像素山脊 × 路口 J",
                     "kind": "ridge-junction"},
                ],
                "primary": True,
            },
            {
                "id": "P1-snowline",
                "name": "P1 雪线跨线亮度剖线",
                "pointsIndex": [[40, 108], [40, 24]],
                "sampleCount": 169,
                "sampleStepM": 10.0,
                "expectedLengthM": 1680.0,
                "markers": [
                    {"atIndex": [40, round(j_snow, 6)],
                     "label": f"雪线 {snow_z:.0f} m", "kind": "snowline"},
                ],
            },
        ],
        "lighting": {
            "canvasDefault": {"azimuthDeg": 180.0, "altitudeDeg": 35.0,
                               "zExaggeration": 1.0,
                               "convention": "azimuth=光照来向顺时针方位角(正北0)；altitude=太阳高度角"},
            "independentCheckSun": {"azimuthDeg": 120.0, "altitudeDeg": 25.0,
                                    "purpose": "加密选址核对：独立于画布光照控件与坡向估计的外部日照"},
        },
        "sampling": {
            "totalExtraBudgetSamples": 49,
            "budgetNote": "总采样额只够在一处加密：一个 7×7=49 样点的加密补丁",
            "coarseStride": 4,
            "coarsePhaseCol": 1,
            "coarsePhaseRow": 2,
            "patchSize": [7, 7],
            "patchCenterIndex": [80, 60],
            "patchColBounds": [77, 83],
            "patchRowBounds": [57, 63],
            "witnesses": ["independent-sun-couplet", "readable-junction-J"],
        },
        "verification": {
            "primaryProfile": "P0-ridge-junction",
            "phrase": "坡向与解析坡度匹配",
        },
    }
    return base_tile(
        "sample-main",
        "sample-main-ridge-snowpath",
        "同一坡：雪线底图 / 阴面小路底图 / 单像素山脊",
        "解析斜坡高程瓦片主样例：北向 16° 解析坡，1900 m 雪线，阴面等高线小路与山脊路口，"
        "以及恰为一个像素宽的南北向山脊。",
        nx, ny, dx, dy, lat_ref, lon0, lat_north, 0.0, 0.0, plane, extra,
    )


# ---------------------------------------------------------------- 拼缝对

def build_seam_pair() -> list[dict]:
    nx = ny = 64
    dx = dy = 20.0
    lat_ref = 30.0
    plane = {
        "inputId": "seam-slope-input-v1",
        "frame": "metric-enu-global",
        "plane": {"zAtOrigin_m": 1600.0, "aspectDeg": 350.0, "slopeDeg": 14.0},
        "ridges": [
            {"id": "seam-cross-ridge", "axis": "east-west", "at_m": 600.0,
             "widthM": 20.0, "amplitude_m": 45.0, "shape": "triangle",
             "note": "东西向窄脊横穿两图拼缝，用于拼回后的连续性与接缝照明抽测。"},
        ],
    }
    light = {"azimuthDeg": 150.0, "altitudeDeg": 40.0, "zExaggeration": 1.0}
    common_extra = {
        "kind": "cross-tile-seam",
        "group": "seam-pair",
        "lighting": {"canvasDefault": light, "seamProbe": light},
        "seam": {"seamGlobalXM": 1270.0,
                 "westEdgeCol": 63, "eastEdgeCol": 0,
                 "note": "西片第63列中心 X=1260，东片第0列中心 X=1280，拼缝位于 X=1270。"},
    }
    west = base_tile(
        "seam-west", "seam-slope-west", "拼缝斜坡·西片（第一次生成）",
        "同一解析斜坡的西半幅，独立求值生成；右缘邻接拼缝。",
        nx, ny, dx, dy, lat_ref, 99.9800, 30.0, 0.0, 0.0,
        plane, {**common_extra, "generationPass": "west-pass"})
    east = base_tile(
        "seam-east", "seam-slope-east", "拼缝斜坡·东片（第二次生成）",
        "同一解析斜坡的东半幅，以 frame offset=1280m 独立求值生成；左缘邻接拼缝。",
        nx, ny, dx, dy, lat_ref, 99.9800 + nx * geo_spacings(dx, dy, lat_ref)[0],
        30.0, 1280.0, 0.0, plane,
        {**common_extra, "generationPass": "east-pass"})
    return [west, east]


# ------------------------------------------------------- 平面横跨两幅图

def build_planar_pair() -> list[dict]:
    nx = ny = 48
    dx = dy = 20.0
    lat_ref = 45.0  # 刻意放在 45°N：地理度间距与米间距差异显著
    dlon, dlat = geo_spacings(dx, dy, lat_ref)
    lat_north = lat_ref + (ny - 1) / 2.0 * dlat  # 使中心行纬度恰为 45°
    lon_west0 = 120.5
    plane = {
        "inputId": "planar-cross-input-v1",
        "frame": "metric-enu-global",
        "plane": {"zAtOrigin_m": 1200.0, "aspectDeg": 135.0, "slopeDeg": 12.0},
        "ridges": [],
    }
    extra = {
        "kind": "planar-cross",
        "group": "planar-cross",
        "title": "平面斜坡横跨两幅图（45°N）",
        "verification": {
            "expectedAspectDeg": 135.0,
            "expectedSlopeDeg": 12.0,
            "expectedPhrase": "坡向与解析坡度匹配",
            "note": "投影/实际水平间距域求坡向必须与解析 aspect=135° 一致；"
                    "直接拿经纬度度间距当等长轴的地理域朴素算法会产生约 9.7° 偏差。",
        },
        "lighting": {"canvasDefault": {"azimuthDeg": 315.0, "altitudeDeg": 45.0,
                                       "zExaggeration": 1.0}},
    }
    west = base_tile(
        "planar-cross-west", "planar-cross-west", "平面斜坡跨图·西幅",
        "aspect=135°、slope=12° 的单一解析平面西半幅（45°N）。",
        nx, ny, dx, dy, lat_ref, lon_west0, lat_north, 0.0, 0.0,
        plane, {**extra, "generationPass": "west-pass"})
    east = base_tile(
        "planar-cross-east", "planar-cross-east", "平面斜坡跨图·东幅",
        "同一解析平面东半幅，frame offset=960m；与西幅拼回后为完整平面。",
        nx, ny, dx, dy, lat_ref, lon_west0 + nx * dlon, lat_north,
        960.0, 0.0, plane, {**extra, "generationPass": "east-pass"})
    return [west, east]


def build_manifest(tiles: list[dict]) -> dict:
    def entry(t: dict, default: bool = False) -> dict:
        e = {"id": t["id"], "file": t["provenance"]["generator"] and
             {x["id"]: x["filename"] for x in []}.get(t["id"],
             f'{t["id"]}.tile.json'),
             "title": t["title"], "kind": t.get("kind", "analytic"),
             "group": t.get("group"), "nx": t["grid"]["nx"], "ny": t["grid"]["ny"]}
        if default:
            e["default"] = True
        if t.get("generationPass"):
            e["generationPass"] = t["generationPass"]
        return e

    filenames = {
        "sample-main": "sample-main-ridge-snowpath.tile.json",
        "seam-west": "seam-slope-west.tile.json",
        "seam-east": "seam-slope-east.tile.json",
        "planar-cross-west": "planar-cross-west.tile.json",
        "planar-cross-east": "planar-cross-east.tile.json",
    }
    manifest = {
        "format": "analytic-slope-tile-manifest",
        "formatVersion": 1,
        "generatedBy": "tools/build_tiles.py",
        "root": "tiles/",
        "tiles": [
            {"id": "sample-main", "file": filenames["sample-main"],
             "title": "同一坡：雪线 / 阴面小路 / 1px 山脊",
             "kind": "analytic-sample", "default": True,
             "profile": "P0-ridge-junction"},
            {"id": "seam-west", "file": filenames["seam-west"],
             "title": "拼缝斜坡·西片（第一次生成）", "kind": "cross-tile-seam",
             "group": "seam-pair", "generationPass": "west-pass"},
            {"id": "seam-east", "file": filenames["seam-east"],
             "title": "拼缝斜坡·东片（第二次生成）", "kind": "cross-tile-seam",
             "group": "seam-pair", "generationPass": "east-pass"},
            {"id": "planar-cross-west", "file": filenames["planar-cross-west"],
             "title": "平面斜坡横跨两幅图·西幅（45°N）", "kind": "planar-cross",
             "group": "planar-cross", "generationPass": "west-pass"},
            {"id": "planar-cross-east", "file": filenames["planar-cross-east"],
             "title": "平面斜坡横跨两幅图·东幅（45°N）", "kind": "planar-cross",
             "group": "planar-cross", "generationPass": "east-pass"},
        ],
        "groups": {
            "sample": {"members": ["sample-main"]},
            "seam-pair": {"members": ["seam-west", "seam-east"],
                          "description": "拼缝处斜坡分两次生成再拼回，同朝向抽测接缝照明"},
            "planar-cross": {"members": ["planar-cross-west", "planar-cross-east"],
                             "description": "平面斜坡横跨两幅图，预期坡向与解析坡度匹配"},
        },
    }
    return manifest


def main() -> None:
    TILE_DIR.mkdir(parents=True, exist_ok=True)
    main_tile = build_main_sample()
    seam = build_seam_pair()
    planar = build_planar_pair()
    all_tiles = [main_tile, *seam, *planar]
    filenames = {
        "sample-main": "sample-main-ridge-snowpath.tile.json",
        "seam-west": "seam-slope-west.tile.json",
        "seam-east": "seam-slope-east.tile.json",
        "planar-cross-west": "planar-cross-west.tile.json",
        "planar-cross-east": "planar-cross-east.tile.json",
    }
    for t in all_tiles:
        p = write_tile(t, filenames[t["id"]])
        print(f"wrote {p.relative_to(ROOT)}  "
              f"{t['grid']['nx']}x{t['grid']['ny']}  "
              f"z[{min(min(r) for r in t['elevation']):.2f}.."
              f"{max(max(r) for r in t['elevation']):.2f}] m")
    manifest = build_manifest(all_tiles)
    (TILE_DIR / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote tiles/manifest.json ({len(manifest['tiles'])} tiles)")


if __name__ == "__main__":
    main()
