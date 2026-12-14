#!/usr/bin/env python3
"""把 8 份 Excel 导图导出为浏览器可直接加载的 JS 数据文件。

零依赖：仅用 Python 标准库解析 xlsx（zipfile + xml.etree）。
用法（在仓库根目录）：python tools/generate_data.py
固定生成时间以便复现：python tools/generate_data.py --generated-at "2026-11-29 18:17"
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
R_ID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
SHEETS = {"diagram", "node", "relation", "layout"}
VERSION = 2
NODE_FIELDS = ["id", "name", "other", "parentIndex", "x", "y", "w", "h", "fill"]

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
            target = targets[sheet.get(R_ID, "")]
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


def build_tree(key: str, label: str, xlsx: Path) -> tuple[dict[str, Any], dict[str, Any]]:
    sheets = read_sheets(xlsx)
    node_rows = sheets["node"][1:]
    layout = {row[1]: row for row in sheets["layout"][1:]}
    index = {row[1]: i for i, row in enumerate(node_rows)}

    parent_id: dict[str, str] = {}
    inferred: list[dict[str, str]] = []
    for row in sheets["relation"][1:]:
        if not row[6].startswith("父子"):
            continue
        parent_id[row[3]] = row[2]
        if len(row) > 7 and row[7] == "1":
            inferred.append(
                {"s": row[2], "t": row[3], "sn": row[4], "tn": row[5], "why": row[8]}
            )

    rows: list[list[Any]] = []
    root_id = ""
    root_name = ""
    for row in node_rows:
        nid = row[1]
        pid = parent_id.get(nid)
        parent_index = index[pid] if pid in index else -1
        pos = layout[nid]
        # round() 为银行家舍入，与历史产物一致；不要改成 floor(v + 0.5)。
        node = [nid, row[5], row[6], parent_index] + [
            round(float(pos[k])) for k in (3, 4, 5, 6)
        ]
        if row[9]:
            node.append(row[9])  # fill 是可选的第 9 列
        rows.append(node)
        if parent_index == -1 and not root_id:
            root_id, root_name = nid, row[5]

    d = sheets["diagram"][1]
    stats = {
        "nodes": int(d[2]),
        "edges": int(d[3]),
        "roots": int(d[5]),
        "cycles": int(d[6]),
        "textless": int(d[8]),
        "inferred": int(d[9]),
        "unlinked": int(d[4]),
        "depth": int(d[7]),
        "ok": int(d[10]),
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


def validate(key: str, payload: dict[str, Any], entry: dict[str, Any]) -> None:
    """交叉校验导出的节点行与 Excel 的 diagram 统计。"""
    rows = payload["n"]
    problems: list[str] = []
    for i, row in enumerate(rows, 1):
        if not (len(NODE_FIELDS) - 1 <= len(row) <= len(NODE_FIELDS)):
            problems.append(f"第 {i} 行字段数为 {len(row)}")
        pi = row[3]
        if pi != -1 and not (0 <= pi < len(rows)):
            problems.append(f"第 {i} 行 parentIndex={pi} 越界")

    roots = sum(1 for row in rows if row[3] == -1)
    edges = sum(1 for row in rows if row[3] != -1)
    textless = sum(1 for row in rows if not row[1])
    if roots != 1:
        problems.append(f"根数为 {roots}，应为 1")
    if edges != len(rows) - 1:
        problems.append(f"边数为 {edges}，应为 {len(rows) - 1}")

    children: list[list[int]] = [[] for _ in rows]
    for i, row in enumerate(rows):
        if row[3] != -1:
            children[row[3]].append(i)
    root = next((i for i, row in enumerate(rows) if row[3] == -1), None)
    depth = 0
    if root is not None:
        stack = [(root, 0)]
        while stack:
            i, d = stack.pop()
            depth = max(depth, d)
            stack.extend((c, d + 1) for c in children[i])
    if depth != entry["stats"]["depth"]:
        problems.append(f"实测深度 {depth} 与 diagram 的 {entry['stats']['depth']} 不符")

    measured = {
        "nodes": len(rows),
        "edges": edges,
        "roots": roots,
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


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--generated-at",
        default=None,
        help='固定生成时间，格式 "YYYY-MM-DD HH:MM"；默认取当前时间',
    )
    args = parser.parse_args()
    generated_at = args.generated_at or dt.datetime.now().strftime("%Y-%m-%d %H:%M")

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    entries: list[dict[str, Any]] = []
    for key, label, filename in SOURCES:
        payload, entry = build_tree(key, label, ROOT / filename)
        validate(key, payload, entry)
        text = (
            "window.OD_TREE_DATA = window.OD_TREE_DATA || {}; "
            f'window.OD_TREE_DATA["{key}"] = {render(payload)};\n'
        )
        write(DATA_DIR / f"{key}.js", text)
        entries.append(entry)
        print(f"  {key:<16} {len(payload['n']):>5} 节点  {len(payload['i'])} 条推断")

    manifest = {
        "generatedAt": generated_at,
        "version": VERSION,
        "schema": {"nodeFields": NODE_FIELDS},
        "trees": entries,
    }
    write(
        DATA_DIR / "manifest.js",
        "window.TREE_MANIFEST = " + render(manifest) + ";\n",
    )
    print(f"完成：{len(entries)} 份，生成时间 {generated_at}")


if __name__ == "__main__":
    main()
