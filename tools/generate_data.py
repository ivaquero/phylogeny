#!/usr/bin/env python3
"""把 8 份 Excel 导图导出为浏览器可直接加载的 JS 数据文件。

契约真源是 data/schema.js（手写）：字段名、顺序与可选列都在那里定义，
生成器与页面读同一份契约。Excel 侧一律按表头名定位列，不依赖列序。

零依赖：仅用 Python 标准库解析 xlsx（zipfile + xml.etree）。
用法（在仓库根目录）：
    python tools/generate_data.py                     # 重新生成
    python tools/generate_data.py --check             # 只校验现有产物是否与 xlsx 一致
    python tools/generate_data.py --generated-at "2026-11-29 18:17"   # 固定时间戳便于逐字节复现
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
SCHEMA_PATH = DATA_DIR / "schema.js"
NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
R_ID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
SHEETS = {"diagram", "node", "relation", "layout"}

# 顺序即界面中的文件顺序；不要用字母序替代。
SOURCES = [
    ("amorphea", "Amorphea", "Amorphea.xlsx"),
    ("diaphoretickes", "Diaphoretickes", "Diaphoretickes.xlsx"),
    ("bacteria", "Bacteria", "Bacteria.xlsx"),
    ("protostomia", "Protostomia", "Protostomia.xlsx"),
    ("insecta", "Insecta", "Insecta.xlsx"),
    ("mammalia", "Mammalia", "Mammalia.xlsx"),
    ("fungi", "Fungi", "Fungi.xlsx"),
    ("magnoliophyta", "Magnoliophyta", "Magnoliophyta.xlsx"),
]

# Excel 列一律按表头名定位，映射表在 data/schema.js 的 sources 里，本文件不另存一份。


def cell_text(cell: ET.Element) -> str:
    """内联字符串取 <t>，数值与其它类型取 <v>。"""
    if cell.get("t") == "inlineStr":
        return "".join(node.text or "" for node in cell.findall(".//m:t", NS))
    value = cell.find("m:v", NS)
    return "" if value is None else (value.text or "")


def read_sheets(xlsx: Path) -> dict[str, list[list[str]]]:
    """按工作表名定位，不依赖 sheetN.xml 的固定编号。"""
    with zipfile.ZipFile(xlsx) as archive:
        workbook = ET.fromstring(archive.read("xl/workbook.xml"))
        rels = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
        targets = {rel.get("Id"): rel.get("Target", "").lstrip("/") for rel in rels}
        out: dict[str, list[list[str]]] = {}
        for sheet in workbook.findall(".//m:sheet", NS):
            name = sheet.get("name") or ""
            if name not in SHEETS:
                continue
            target = targets.get(sheet.get(R_ID, ""), "")
            if not target:
                raise ValueError(f"{xlsx.name} 的工作表 {name} 缺少关系映射")
            if not target.startswith("xl/"):
                target = "xl/" + target
            root = ET.fromstring(archive.read(target))
            out[name] = [
                [cell_text(c) for c in row.findall("m:c", NS)]
                for row in root.findall(".//m:sheetData/m:row", NS)
            ]
        missing = SHEETS - out.keys()
        if missing:
            raise ValueError(f"{xlsx.name} 缺少工作表：{sorted(missing)}")
        return out


def index_by_header(rows: list[list[str]]) -> dict[str, int]:
    """用表头名建立列下标，表头改名时立刻报错而不是静默错位。"""
    if not rows:
        raise ValueError("空工作表")
    return {name: i for i, name in enumerate(rows[0])}


def read_schema(path: Path) -> dict[str, Any]:
    """读取手写契约 data/schema.js：文件内容是一个 JSON 对象。"""
    if not path.exists():
        raise FileNotFoundError(f"缺少契约文件 {path}")
    text = path.read_text(encoding="utf-8")
    schema = json.loads(text[text.index("{") : text.rindex("}") + 1])
    fields = schema.get("nodeFields") or []
    optional = schema.get("optionalFields") or []
    if not fields:
        raise ValueError("schema.js 未声明 nodeFields")
    for i, name in enumerate(optional):
        if name not in fields:
            raise ValueError(f"可选字段 {name} 不在 nodeFields 中")
        if fields.index(name) != len(fields) - len(optional) + i:
            raise ValueError(f"可选字段必须位于 nodeFields 末尾：{name}")
    if not schema.get("version"):
        raise ValueError("schema.js 未声明 version")

    # requiredFields 是页面渲染所需的字段子集；契约没声明时按“非可选字段”推导。
    required = schema.get("requiredFields")
    if required is None:
        required = [name for name in fields if name not in optional]
    else:
        for name in required:
            if name not in fields:
                raise ValueError(f"必需字段 {name} 不在 nodeFields 中")
        for name in optional:
            if name in required:
                raise ValueError(f"字段 {name} 同时被声明为必需与可选")
    schema["requiredFields"] = required

    # sources 是 Excel 表头名 → 契约字段的映射，生成器按它定位列，不再硬编码表头。
    sources = schema.get("sources")
    if not sources:
        raise ValueError("schema.js 未声明 sources（Excel 列映射）")
    for sheet in ("node", "layout", "relation", "diagram"):
        if sheet not in sources:
            raise ValueError(f"schema.js 的 sources 缺少 {sheet} 表的列映射")
    return schema


def build_row(schema: dict[str, Any], values: dict[str, Any]) -> list[Any]:
    """按契约顺序输出节点行；可选列为空时省略（可选列必在末尾）。"""
    optional = schema.get("optionalFields", [])
    row: list[Any] = []
    for name in schema["nodeFields"]:
        value = values.get(name, "")
        if name in optional and value == "":
            continue
        row.append(value)
    return row


def build_tree(
    key: str, label: str, xlsx: Path, schema: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any]]:
    sheets = read_sheets(xlsx)
    src = schema["sources"]
    node_cols = index_by_header(sheets["node"])
    rel_cols = index_by_header(sheets["relation"])
    lay_cols = index_by_header(sheets["layout"])
    dia_cols = index_by_header(sheets["diagram"])
    node_rows = sheets["node"][1:]
    layout = {row[lay_cols[src["layout"]["id"]]]: row for row in sheets["layout"][1:]}
    index = {row[node_cols[src["node"]["id"]]]: i for i, row in enumerate(node_rows)}

    parent_id: dict[str, str] = {}
    inferred: list[dict[str, str]] = []
    for row in sheets["relation"][1:]:
        if not row[rel_cols[src["relation"]["type"]]].startswith("父子"):
            continue
        source = row[rel_cols[src["relation"]["source"]]]
        target = row[rel_cols[src["relation"]["target"]]]
        parent_id[target] = source
        if row[rel_cols[src["relation"]["review"]]] == "1":
            inferred.append(
                {
                    "s": source,
                    "t": target,
                    "sn": row[rel_cols[src["relation"]["sourceName"]]],
                    "tn": row[rel_cols[src["relation"]["targetName"]]],
                    "why": row[rel_cols[src["relation"]["reason"]]],
                }
            )

    rows: list[list[Any]] = []
    root_id = ""
    root_name = ""
    for row in node_rows:
        nid = row[node_cols[src["node"]["id"]]]
        pid = parent_id.get(nid)
        parent_index = index.get(pid, -1)
        if nid not in layout:
            raise ValueError(f"{xlsx.name} 的节点 {nid} 在 layout 表中缺失")
        pos = layout[nid]
        values = {
            "id": nid,
            "name": row[node_cols[src["node"]["name"]]],
            "other": row[node_cols[src["node"]["other"]]],
            "parentIndex": parent_index,
            # round() 为银行家舍入，与历史产物一致；不要改成 floor(v + 0.5)。
            "x": round(float(pos[lay_cols[src["layout"]["x"]]])),
            "y": round(float(pos[lay_cols[src["layout"]["y"]]])),
            "w": round(float(pos[lay_cols[src["layout"]["w"]]])),
            "h": round(float(pos[lay_cols[src["layout"]["h"]]])),
            "fill": row[node_cols[src["node"]["fill"]]],
        }
        rows.append(build_row(schema, values))
        if parent_index == -1 and not root_id:
            root_id, root_name = nid, values["name"]

    d = sheets["diagram"][1]
    stats = {
        name: int(d[dia_cols[column]]) for name, column in src["diagram"].items()
    }
    payload = {"n": rows, "i": inferred}
    entry = {
        "key": key,
        "label": label,
        "file": xlsx.name,
        "data": f"data/{key}.js",
        "root": root_id,
        "rootName": root_name,
        "stats": stats,
        "inferredList": inferred,
    }
    return payload, entry


def validate(
    key: str, payload: dict[str, Any], entry: dict[str, Any], schema: dict[str, Any]
) -> None:
    """交叉校验导出的节点行与 Excel 的 diagram 统计。"""
    rows = payload["n"]
    fields = schema["nodeFields"]
    full = len(fields)
    required = len(schema["requiredFields"])
    # 字段下标从契约推导，不写死 row[1] / row[3] 这类位置。
    idx = {name: i for i, name in enumerate(fields)}
    problems: list[str] = []
    for i, row in enumerate(rows, 1):
        if not (required <= len(row) <= full):
            problems.append(f"第 {i} 行字段数为 {len(row)}")
        pi = row[idx["parentIndex"]]
        if pi != -1 and not (0 <= pi < len(rows)):
            problems.append(f"第 {i} 行 parentIndex={pi} 越界")

    roots = sum(1 for row in rows if row[idx["parentIndex"]] == -1)
    edges = sum(1 for row in rows if row[idx["parentIndex"]] != -1)
    textless = sum(1 for row in rows if not row[idx["name"]])
    if roots != 1:
        problems.append(f"根数为 {roots}，应为 1")
    if edges != len(rows) - 1:
        problems.append(f"边数为 {edges}，应为 {len(rows) - 1}")

    children: list[list[int]] = [[] for _ in rows]
    for i, row in enumerate(rows):
        if row[idx["parentIndex"]] != -1:
            children[row[idx["parentIndex"]]].append(i)
    root = next((i for i, row in enumerate(rows) if row[idx["parentIndex"]] == -1), None)
    depth = 0
    cycles = 0
    # 显式环检测：沿父链回溯回到自身即为环
    for i in range(len(rows)):
        cur = i
        steps = 0
        while rows[cur][idx["parentIndex"]] != -1 and steps <= len(rows):
            cur = rows[cur][idx["parentIndex"]]
            steps += 1
            if cur == i:
                cycles = 1
                problems.append(f"第 {i + 1} 行处于父子环中")
                break
    reachable = [False] * len(rows)
    if root is not None:
        stack = [(root, 0)]
        while stack:
            i, d = stack.pop()
            if reachable[i]:
                continue
            reachable[i] = True
            depth = max(depth, d)
            stack.extend((c, d + 1) for c in children[i])
    orphan = sum(1 for r in reachable if not r)
    if orphan:
        problems.append(f"{orphan} 个节点无法从根节点到达（父子关系断链或成环）")
    if depth != entry["stats"]["depth"]:
        problems.append(
            f"实测深度 {depth} 与 diagram 的 {entry['stats']['depth']} 不符"
        )

    measured = {
        "nodes": len(rows),
        "edges": edges,
        "roots": roots,
        "cycles": cycles,
        "textless": textless,
        "inferred": len(payload["i"]),
    }
    for field, actual in measured.items():
        declared = entry["stats"][field]
        if actual != declared:
            problems.append(f"{field}：实测 {actual}，diagram 声明 {declared}")

    if problems:
        raise ValueError(f"{key} 校验失败：\n  - " + "\n  - ".join(problems))


def render(value: Any) -> str:
    """递归保留历史产物的 `{ "k": v }` 字面风格（含嵌套对象）。"""
    if isinstance(value, dict):
        if not value:
            return "{}"
        items = ", ".join(
            json.dumps(key, ensure_ascii=False) + ": " + render(item)
            for key, item in value.items()
        )
        return "{ " + items + " }"
    if isinstance(value, list):
        return "[" + ", ".join(render(item) for item in value) + "]"
    return json.dumps(value, ensure_ascii=False)


def write(path: Path, text: str) -> None:
    with open(path, "w", encoding="utf-8", newline="\r\n") as stream:
        stream.write(text)


def render_tree_js(key: str, payload: dict[str, Any]) -> str:
    return (
        "window.OD_TREE_DATA = window.OD_TREE_DATA || {}; "
        f'window.OD_TREE_DATA["{key}"] = {render(payload)};\n'
    )


def render_manifest_js(
    generated_at: str, schema: dict[str, Any], entries: list[dict[str, Any]]
) -> str:
    manifest = {
        "generatedAt": generated_at,
        "version": schema["version"],
        "schema": {
            "nodeFields": schema["nodeFields"],
            "requiredFields": schema["requiredFields"],
            "optionalFields": schema.get("optionalFields", []),
        },
        "trees": entries,
    }
    return "window.TREE_MANIFEST = " + render(manifest) + ";\n"


def existing_generated_at() -> str | None:
    """从现有 manifest.js 里取回生成时间，便于 --check 逐字节比对。"""
    path = DATA_DIR / "manifest.js"
    if not path.exists():
        return None
    text = path.read_text(encoding="utf-8")
    try:
        return json.loads(text[text.index("{") : text.rindex("}") + 1])["generatedAt"]
    except (ValueError, KeyError):
        return None


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--generated-at",
        default=None,
        help='固定生成时间，格式 "YYYY-MM-DD HH:MM"；默认取当前时间',
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="只校验现有产物是否与 xlsx 一致，不写文件；有差异时退出码为 1",
    )
    args = parser.parse_args()

    schema = read_schema(SCHEMA_PATH)
    generated_at = args.generated_at or dt.datetime.now().strftime("%Y-%m-%d %H:%M")
    if args.check and not args.generated_at:
        generated_at = existing_generated_at() or generated_at

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    entries: list[dict[str, Any]] = []
    stale: list[str] = []
    for key, label, filename in SOURCES:
        payload, entry = build_tree(key, label, ROOT / filename, schema)
        validate(key, payload, entry, schema)
        text = render_tree_js(key, payload)
        target = DATA_DIR / f"{key}.js"
        if args.check:
            current = target.read_text(encoding="utf-8") if target.exists() else ""
            if current != text:
                stale.append(key)
        else:
            write(target, text)
        entries.append(entry)
        print(f"  {key:<16} {len(payload['n']):>5} 节点  {len(payload['i'])} 条推断")

    manifest_text = render_manifest_js(generated_at, schema, entries)
    manifest_path = DATA_DIR / "manifest.js"
    if args.check:
        current = (
            manifest_path.read_text(encoding="utf-8") if manifest_path.exists() else ""
        )
        if current != manifest_text:
            stale.append("manifest.js")
    else:
        write(manifest_path, manifest_text)

    if args.check:
        if stale:
            print("产物与 xlsx 不一致：" + "、".join(stale), file=sys.stderr)
            sys.exit(1)
        print(f"校验通过：{len(entries)} 份产物与 xlsx 一致")
    else:
        print(f"完成：{len(entries)} 份，生成时间 {generated_at}")


if __name__ == "__main__":
    main()
