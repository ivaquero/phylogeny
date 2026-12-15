#!/usr/bin/env node
/**
 * 把 8 份 Excel 导图导出为浏览器可直接加载的 JS 数据文件。
 *
 * 契约真源是 data/schema.ts（编译为 schema.js）：字段名、顺序与可选列都在那里定义，
 * 生成器与页面读同一份契约。Excel 侧一律按表头名定位列，不依赖列序。
 *
 * 零第三方运行时依赖：仅用 Node 标准库解析 xlsx（zlib + 手写 ZIP/XML 读层）。
 * 用法（在仓库根目录，经 pnpm scripts）：
 *     pnpm gen                                   # 重新生成
 *     pnpm check                                 # 只校验现有产物是否与 xlsx 一致
 *     node tools/generate_data.js --generated-at "2026-11-29 18:17"
 */

import * as fs from "node:fs";
import * as path from "node:path";
// 副作用导入：src/core.js 把纯逻辑挂到 globalThis.PhyCore，与浏览器端共用同一份实现。
import "../src/core";
import { SheetData, readSheet, readSharedStrings, readZipEntries, scanElements, type XmlAttrs } from "./xlsx";

// ---------------------------------------------------------------------------
// 常量与类型
// ---------------------------------------------------------------------------

const ROOT = path.resolve(__dirname, "..");
export const DATA_DIR = path.join(ROOT, "data");
/** 契约真源是 schema.ts；生成器与页面都读它的编译产物 schema.js，确保同一份定义。 */
export const SCHEMA_PATH = path.join(DATA_DIR, "schema.js");
const SHEETS = new Set(["diagram", "node", "relation", "layout"]);

/** 契约规定 fill 是 6/8 位 hex 颜色；规则来自 src/core.ts，与页面同口径。 */
export const HEX_COLOR = { test: (value: unknown): boolean => PhyCore.isHexColor(value) };

/** 顺序即界面中的文件顺序；不要用字母序替代。 */
export const SOURCES: ReadonlyArray<readonly [string, string, string]> = [
  ["amorphea", "Amorphea", "Amorphea.xlsx"],
  ["diaphoretickes", "Diaphoretickes", "Diaphoretickes.xlsx"],
  ["bacteria", "Bacteria", "Bacteria.xlsx"],
  ["protostomia", "Protostomia", "Protostomia.xlsx"],
  ["insecta", "Insecta", "Insecta.xlsx"],
  ["mammalia", "Mammalia", "Mammalia.xlsx"],
  ["fungi", "Fungi", "Fungi.xlsx"],
  ["magnoliophyta", "Magnoliophyta", "Magnoliophyta.xlsx"],
];

export type Cell = string | number;
export type Row = Cell[];
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface Schema {
  version: number;
  nodeFields: string[];
  requiredFields: string[];
  optionalFields: string[];
  sources: Record<string, Record<string, string>>;
}

export interface Inferred {
  s: string;
  t: string;
  sn: string;
  tn: string;
  why: string;
}

export interface Payload {
  n: Row[];
  i: Inferred[];
}

export interface Stats {
  [name: string]: number;
}

export interface Entry {
  key: string;
  label: string;
  file: string;
  data: string;
  root: string;
  rootName: string;
  stats: Stats;
  inferredList: Inferred[];
}

// ---------------------------------------------------------------------------
// xlsx 工作簿读取（按表名定位，不依赖 sheetN.xml 固定编号）
// ---------------------------------------------------------------------------

function relationId(attrs: XmlAttrs): string {
  return attrs["r:id"] ?? attrs["id"] ?? "";
}

export function readSheets(xlsx: string): Record<string, SheetData> {
  const entries = readZipEntries(fs.readFileSync(xlsx));
  const workbookXml = entries.get("xl/workbook.xml")?.toString("utf8");
  const relsXml = entries.get("xl/_rels/workbook.xml.rels")?.toString("utf8");
  if (workbookXml === undefined || relsXml === undefined) {
    throw new Error(`${path.basename(xlsx)} 缺少 workbook.xml 或关系表`);
  }

  // 文本可能存在单元格内联（inlineStr），也可能放在工作簿级共享字符串表里。
  // Excel 打开另存为后默认改用后者，两种都必须支持，否则会把文本读成下标。
  const sharedXml = entries.get("xl/sharedStrings.xml")?.toString("utf8");
  const shared = sharedXml === undefined ? null : readSharedStrings(sharedXml);

  const targets: Record<string, string> = {};
  for (const rel of scanElements(relsXml, "Relationship")) {
    const id = rel.attrs["Id"] ?? "";
    targets[id] = (rel.attrs["Target"] ?? "").replace(/^\//, "");
  }

  const out: Record<string, SheetData> = {};
  for (const sheet of scanElements(workbookXml, "sheet")) {
    const name = sheet.attrs["name"] ?? "";
    if (!SHEETS.has(name)) continue;
    let target = targets[relationId(sheet.attrs)] ?? "";
    if (!target) throw new Error(`${path.basename(xlsx)} 的工作表 ${name} 缺少关系映射`);
    if (!target.startsWith("xl/")) target = "xl/" + target;
    const xml = entries.get(target)?.toString("utf8");
    if (xml === undefined) throw new Error(`${path.basename(xlsx)} 找不到工作表 ${target}`);
    out[name] = readSheet(xml, name, shared);
  }

  const missing = [...SHEETS].filter((name) => !(name in out)).sort();
  if (missing.length) {
    throw new Error(`${path.basename(xlsx)} 缺少工作表：${missing.join(", ")}`);
  }
  return out;
}

/** 用表头名建立列下标；表头重名时立刻报错而不是静默错位。 */
export function indexByHeader(rows: string[][]): Record<string, number> {
  if (!rows.length) throw new Error("空工作表");
  const cols: Record<string, number> = {};
  rows[0].forEach((name, i) => {
    if (!name) return;
    if (name in cols) throw new Error(`表头 '${name}' 重复出现`);
    cols[name] = i;
  });
  return cols;
}

// ---------------------------------------------------------------------------
// 契约读取
// ---------------------------------------------------------------------------

/** 读取编译后的契约：schema.js 是经典脚本，对象字面量可直接按 JSON 解析。 */
export function readSchema(filePath: string): Schema {
  if (!fs.existsSync(filePath)) throw new Error(`缺少契约文件 ${filePath}`);
  let text = fs.readFileSync(filePath, "utf8");
  // 经典脚本不变量：浏览器直接 <script> 加载，任何模块语句都会让它崩溃。
  // 注释里提到这些词不算，只检查行首（允许缩进）出现的语句。
  if (/^\s*(?:import\s|export\s|require\s*\(|module\.exports|exports\.)/m.test(text)) {
    throw new Error(`${filePath} 必须保持为经典脚本（不含 import/export/require）`);
  }
  // 容错：也接受编译产物 schema.js（有 "use strict" 前缀与 /// 引用注释）。
  text = text.replace(/^\s*"use strict";\s*/, "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error(`${filePath} 中没有找到契约对象`);
  const schema = JSON.parse(text.slice(start, end + 1)) as Schema;

  const fields = schema.nodeFields ?? [];
  const optional = schema.optionalFields ?? [];
  if (!fields.length) throw new Error("schema.js 未声明 nodeFields");
  for (let i = 0; i < optional.length; i++) {
    const name = optional[i];
    const at = fields.indexOf(name);
    if (at < 0) throw new Error(`可选字段 ${name} 不在 nodeFields 中`);
    if (at !== fields.length - optional.length + i) {
      throw new Error(`可选字段必须位于 nodeFields 末尾：${name}`);
    }
  }
  if (!schema.version) throw new Error("schema.js 未声明 version");

  // requiredFields 是页面渲染所需的字段子集；契约没声明时按“非可选字段”推导。
  const declaredRequired = schema.requiredFields;
  if (declaredRequired === undefined || declaredRequired === null) {
    schema.requiredFields = fields.filter((name) => !optional.includes(name));
  } else {
    for (const name of declaredRequired) {
      if (!fields.includes(name)) throw new Error(`必需字段 ${name} 不在 nodeFields 中`);
    }
    for (const name of optional) {
      if (declaredRequired.includes(name)) {
        throw new Error(`字段 ${name} 同时被声明为必需与可选`);
      }
    }
    schema.requiredFields = declaredRequired;
  }

  const sources = schema.sources;
  if (!sources) throw new Error("schema.js 未声明 sources（Excel 列映射）");
  for (const sheet of ["node", "layout", "relation", "diagram"]) {
    if (!(sheet in sources)) throw new Error(`schema.js 的 sources 缺少 ${sheet} 表的列映射`);
  }
  return schema;
}

// ---------------------------------------------------------------------------
// 单元格与行
// ---------------------------------------------------------------------------

export function cell(row: string[], cols: Record<string, number>, name: string): string {
  const i = cols[name];
  if (i === undefined || i >= row.length) return "";
  return row[i];
}

export function number(row: string[], cols: Record<string, number>, name: string, where: string): number {
  const raw = cell(row, cols, name);
  if (raw === "") throw new Error(`${where} 的 ${name} 为空`);
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${where} 的 ${name}='${raw}' 不是数字`);
  return value;
}

function checkSources(
  xlsxName: string,
  sheet: SheetData,
  cols: Record<string, number>,
  mapping: Record<string, string>,
): void {
  const missing = [...new Set(Object.values(mapping).filter((header) => !(header in cols)))].sort();
  if (missing.length) {
    throw new Error(`${xlsxName} 的 ${sheet.name} 表缺少表头列：${missing.join("、")}`);
  }
}

export function buildRow(schema: Schema, values: Record<string, Cell>): Row {
  const optional = schema.optionalFields ?? [];
  const row: Row = [];
  for (const name of schema.nodeFields) {
    const value = values[name] ?? "";
    if (optional.includes(name) && value === "") continue;
    row.push(value);
  }
  return row;
}

/**
 * Python round() 的银行家舍入（round half to even）。
 * 不要改成 Math.round 的 floor(v+0.5)，否则产物会整体位移。
 */
export function bankersRound(x: number): number {
  const low = Math.floor(x);
  const frac = x - low;
  // 固定绝对容差：不用 EPSILON*|x|，否则大数时容差带会膨胀到 ±0.2 以上。
  // 坐标量级在 1e4 以内，1e-9 足够覆盖浮点表示误差且不改变任何历史产物。
  if (Math.abs(frac - 0.5) <= 1e-9) {
    return low % 2 === 0 ? low : low + 1;
  }
  return Math.round(x);
}

function parentOf(row: Row, parentIdx: number, total: number): number {
  if (parentIdx >= row.length) return -1;
  const p = row[parentIdx];
  if (typeof p !== "number" || !Number.isInteger(p) || p < -1 || p >= total) return -1;
  return p;
}

/**
 * 统计父子关系里的环数（每个环只计一次）。
 * 算法在 src/core.ts，与页面共用；这里只做「行下标 → 父行引用」的适配。
 */
export function countCycles(rows: Row[], parentIdx: number): number {
  const parentOfIndex = (i: number): number | null => {
    const p = parentOf(rows[i], parentIdx, rows.length);
    return p === -1 ? null : p;
  };
  // core 用节点引用作键；这里节点即行下标，传 0..n-1 的引用数组。
  const indices = rows.map((_, i) => i);
  return PhyCore.countCycles<number>(indices, parentOfIndex).count;
}

// ---------------------------------------------------------------------------
// 建树与校验
// ---------------------------------------------------------------------------

/** Python int() 的严格口径：不接受 "1.0" 这类浮点文本。 */
function parseIntCell(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[-+]?\d+$/.test(trimmed)) return null;
  return Number.parseInt(trimmed, 10);
}

export function buildTree(
  key: string,
  label: string,
  xlsx: string,
  schema: Schema,
): [Payload, Entry] {
  const sheets = readSheets(xlsx);
  const src = schema.sources;
  const nodeSheet = sheets["node"];
  const relSheet = sheets["relation"];
  const laySheet = sheets["layout"];
  const diaSheet = sheets["diagram"];
  const nodeCols = indexByHeader(nodeSheet.rows);
  const relCols = indexByHeader(relSheet.rows);
  const layCols = indexByHeader(laySheet.rows);
  const diaCols = indexByHeader(diaSheet.rows);
  checkSources(path.basename(xlsx), nodeSheet, nodeCols, src["node"]);
  checkSources(path.basename(xlsx), relSheet, relCols, src["relation"]);
  checkSources(path.basename(xlsx), laySheet, layCols, src["layout"]);
  checkSources(path.basename(xlsx), diaSheet, diaCols, src["diagram"]);
  const nodeRows = nodeSheet.rows.slice(1);

  // diagram 表只应有一行统计；多行时取第一行会悄悄丢掉后面的数据。
  if (diaSheet.rows.length !== 2) {
    throw new Error(
      `${path.basename(xlsx)} 的 diagram 表应只有 1 行统计，实际 ${diaSheet.rows.length - 1} 行`,
    );
  }

  // id 必须唯一：重复会让下面的索引静默覆盖，且不会报错。
  const layout = new Map<string, string[]>();
  laySheet.rows.slice(1).forEach((row, i) => {
    const lid = cell(row, layCols, src["layout"]["id"]);
    if (!lid) throw new Error(`${path.basename(xlsx)} 的 layout 表第 ${laySheet.excelRow(i + 1)} 行 node_id 为空`);
    if (layout.has(lid)) {
      throw new Error(`${path.basename(xlsx)} 的 layout 表第 ${laySheet.excelRow(i + 1)} 行 id=${lid} 重复`);
    }
    layout.set(lid, row);
  });

  const index = new Map<string, number>();
  nodeRows.forEach((row, i) => {
    const nid = cell(row, nodeCols, src["node"]["id"]);
    if (!nid) throw new Error(`${path.basename(xlsx)} 的 node 表第 ${nodeSheet.excelRow(i + 1)} 行 node_id 为空`);
    if (index.has(nid)) {
      throw new Error(`${path.basename(xlsx)} 的 node 表第 ${nodeSheet.excelRow(i + 1)} 行 id=${nid} 重复`);
    }
    index.set(nid, i);
  });

  const parentId = new Map<string, string>();
  const inferred: Inferred[] = [];
  relSheet.rows.slice(1).forEach((row, i) => {
    if (!cell(row, relCols, src["relation"]["type"]).startsWith("父子")) return;
    const source = cell(row, relCols, src["relation"]["source"]);
    const target = cell(row, relCols, src["relation"]["target"]);
    if (!source || !target) {
      throw new Error(`${path.basename(xlsx)} 的 relation 表第 ${relSheet.excelRow(i + 1)} 行父子关系缺少端点`);
    }
    if (parentId.has(target)) {
      throw new Error(
        `${path.basename(xlsx)} 的 relation 表第 ${relSheet.excelRow(i + 1)} 行：子节点 ${target} 已有父节点 ` +
        `${parentId.get(target)}，不能同时指向 ${source}`,
      );
    }
    parentId.set(target, source);
    if (cell(row, relCols, src["relation"]["review"]) === "1") {
      inferred.push({
        s: source,
        t: target,
        sn: cell(row, relCols, src["relation"]["sourceName"]),
        tn: cell(row, relCols, src["relation"]["targetName"]),
        why: cell(row, relCols, src["relation"]["reason"]),
      });
    }
  });

  const rows: Row[] = [];
  let rootId = "";
  let rootName = "";
  nodeRows.forEach((row, i) => {
    const nid = cell(row, nodeCols, src["node"]["id"]);
    const pid = parentOfMap(parentId, nid);
    let parentIndex: number;
    if (pid === undefined) {
      parentIndex = -1;
    } else if (!index.has(pid)) {
      // 父 id 不在 node 表里：点名具体行与父 id，而不是最后以「根数不对」报错。
      throw new Error(
        `${path.basename(xlsx)} 的 node 表第 ${nodeSheet.excelRow(i + 1)} 行：节点 ${nid} 的父节点 ` +
        `${pid} 不在 node 表中`,
      );
    } else {
      parentIndex = index.get(pid)!;
    }
    const pos = layout.get(nid);
    if (pos === undefined) {
      throw new Error(
        `${path.basename(xlsx)} 的 node 表第 ${nodeSheet.excelRow(i + 1)} 行：节点 ${nid} 在 layout 表中缺失`,
      );
    }
    const where = `${path.basename(xlsx)} 的节点 ${nid}`;
    const fill = cell(row, nodeCols, src["node"]["fill"]);
    if (fill && !HEX_COLOR.test(fill)) {
      throw new Error(`${where} 的 fill='${fill}' 不是 6/8 位 hex 颜色`);
    }
    const values: Record<string, Cell> = {
      id: nid,
      name: cell(row, nodeCols, src["node"]["name"]),
      other: cell(row, nodeCols, src["node"]["other"]),
      parentIndex,
      x: bankersRound(number(pos, layCols, src["layout"]["x"], where)),
      y: bankersRound(number(pos, layCols, src["layout"]["y"], where)),
      w: bankersRound(number(pos, layCols, src["layout"]["w"], where)),
      h: bankersRound(number(pos, layCols, src["layout"]["h"], where)),
      fill,
    };
    rows.push(buildRow(schema, values));
    if (parentIndex === -1 && !rootId) {
      rootId = nid;
      rootName = values["name"] as string;
    }
  });

  const d = diaSheet.rows[1];
  const stats: Stats = {};
  for (const [name, column] of Object.entries(src["diagram"])) {
    const raw = cell(d, diaCols, column);
    if (raw === "") throw new Error(`${path.basename(xlsx)} 的 diagram 表缺少统计项 ${column}`);
    const parsed = parseIntCell(raw);
    if (parsed === null) {
      throw new Error(
        `${path.basename(xlsx)} 的 diagram 表第 ${diaSheet.excelRow(1)} 行 ${column}='${raw}' 不是整数`,
      );
    }
    stats[name] = parsed;
  }

  const payload: Payload = { n: rows, i: inferred };
  const entry: Entry = {
    key,
    label,
    file: path.basename(xlsx),
    data: `data/${key}.js`,
    root: rootId,
    rootName,
    stats,
    inferredList: inferred,
  };
  return [payload, entry];
}

/** 交叉校验导出的节点行与 Excel 的 diagram 统计。 */
export function validate(key: string, payload: Payload, entry: Entry, schema: Schema): void {
  const rows = payload.n;
  const fields = schema.nodeFields;
  const maxLen = fields.length;
  const minLen = schema.requiredFields.length;
  // 字段下标从契约推导，不写死 row[1] / row[3] 这类位置。
  const idx: Record<string, number> = {};
  fields.forEach((name, i) => { idx[name] = i; });
  const problems: string[] = [];
  rows.forEach((row, i) => {
    if (!(minLen <= row.length && row.length <= maxLen)) {
      problems.push(`第 ${i + 1} 行字段数为 ${row.length}`);
    }
    const pi = row[idx["parentIndex"]];
    if (pi !== -1 && !(typeof pi === "number" && pi >= 0 && pi < rows.length)) {
      problems.push(`第 ${i + 1} 行 parentIndex=${pi} 越界`);
    }
  });

  const roots = rows.filter((row) => row[idx["parentIndex"]] === -1).length;
  const edges = rows.filter((row) => row[idx["parentIndex"]] !== -1).length;
  const textless = rows.filter((row) => !row[idx["name"]]).length;
  if (roots !== 1) problems.push(`根数为 ${roots}，应为 1`);
  if (edges !== rows.length - 1) problems.push(`边数为 ${edges}，应为 ${rows.length - 1}`);

  const children: number[][] = rows.map(() => []);
  rows.forEach((row, i) => {
    const pi = row[idx["parentIndex"]];
    if (pi !== -1) children[pi as number].push(i);
  });
  const rootIndex = rows.findIndex((row) => row[idx["parentIndex"]] === -1);
  let depth = 0;
  const cycles = countCycles(rows, idx["parentIndex"]);
  if (cycles) problems.push(`父子关系存在 ${cycles} 个环`);
  const reachable = Array.from({ length: rows.length }, () => false);
  if (rootIndex >= 0) {
    const stack: Array<[number, number]> = [[rootIndex, 0]];
    while (stack.length) {
      const [i, d] = stack.pop()!;
      if (reachable[i]) continue;
      reachable[i] = true;
      depth = Math.max(depth, d);
      for (const c of children[i]) stack.push([c, d + 1]);
    }
  }
  const orphan = reachable.filter((r) => !r).length;
  if (orphan) problems.push(`${orphan} 个节点无法从根节点到达（父子关系断链或成环）`);
  if (depth !== entry.stats["depth"]) {
    problems.push(`实测深度 ${depth} 与 diagram 的 ${entry.stats["depth"]} 不符`);
  }

  const measured: Stats = {
    nodes: rows.length,
    edges,
    roots,
    cycles,
    textless,
    inferred: payload.i.length,
  };
  for (const [field, actual] of Object.entries(measured)) {
    const declared = entry.stats[field];
    if (actual !== declared) problems.push(`${field}：实测 ${actual}，diagram 声明 ${declared}`);
  }

  if (problems.length) {
    throw new Error(`${key} 校验失败：\n  - ${problems.join("\n  - ")}`);
  }
}

// ---------------------------------------------------------------------------
// 产物渲染
// ---------------------------------------------------------------------------

/** 递归保留历史产物的 `{ "k": v }` 字面风格（含嵌套对象）。 */
export function render(value: unknown): string {
  if (value !== null && typeof value === "object") {
    if (Array.isArray(value)) return "[" + value.map(render).join(", ") + "]";
    const items = Object.entries(value as Record<string, unknown>);
    if (!items.length) return "{}";
    return "{ " + items.map(([k, v]) => JSON.stringify(k) + ": " + render(v)).join(", ") + " }";
  }
  return JSON.stringify(value);
}

/** Python 的 open(..., newline="\r\n") 效果：产物统一用 CRLF 行尾。 */
export function write(filePath: string, text: string): void {
  fs.writeFileSync(filePath, text.replace(/\r?\n/g, "\r\n"), { encoding: "utf8" });
}

/** Python Path.read_text() 的 universal newline 行为。 */
export function readTextUniversal(filePath: string): string {
  return fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function renderTreeJs(key: string, payload: Payload): string {
  return `window.OD_TREE_DATA = window.OD_TREE_DATA || {}; window.OD_TREE_DATA["${key}"] = ${render(payload)};\n`;
}

export function renderManifestJs(generatedAt: string, schema: Schema, entries: Entry[]): string {
  const manifest = {
    generatedAt,
    version: schema.version,
    schema: {
      nodeFields: schema.nodeFields,
      requiredFields: schema.requiredFields,
      optionalFields: schema.optionalFields ?? [],
    },
    trees: entries,
  };
  return "window.TREE_MANIFEST = " + render(manifest) + ";\n";
}

export function existingGeneratedAt(): string | null {
  const manifestPath = path.join(DATA_DIR, "manifest.js");
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const text = fs.readFileSync(manifestPath, "utf8");
    const obj = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { generatedAt?: string };
    return obj.generatedAt ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parentOfMap(map: Map<string, string>, key: string): string | undefined {
  return map.get(key);
}

function nowStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function main(argv: string[] = process.argv.slice(2)): void {
  let generatedAtArg: string | null = null;
  let checkOnly = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--generated-at") {
      generatedAtArg = argv[++i] ?? "";
    } else if (argv[i] === "--check") {
      checkOnly = true;
    } else {
      throw new Error(`未知参数 ${argv[i]}`);
    }
  }

  const schema = readSchema(SCHEMA_PATH);
  let generatedAt = generatedAtArg ?? nowStamp();
  if (checkOnly && !generatedAtArg) {
    generatedAt = existingGeneratedAt() ?? generatedAt;
  }

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const entries: Entry[] = [];
  const stale: string[] = [];
  for (const [key, label, filename] of SOURCES) {
    const [payload, entry] = buildTree(key, label, path.join(ROOT, filename), schema);
    validate(key, payload, entry, schema);
    const text = renderTreeJs(key, payload);
    const target = path.join(DATA_DIR, `${key}.js`);
    if (checkOnly) {
      const current = fs.existsSync(target) ? readTextUniversal(target) : "";
      if (current !== text) stale.push(key);
    } else {
      write(target, text);
    }
    entries.push(entry);
    console.log(`  ${key.padEnd(16)} ${String(payload.n.length).padStart(5)} 节点  ${payload.i.length} 条推断`);
  }

  const manifestText = renderManifestJs(generatedAt, schema, entries);
  const manifestPath = path.join(DATA_DIR, "manifest.js");
  if (checkOnly) {
    const current = fs.existsSync(manifestPath) ? readTextUniversal(manifestPath) : "";
    if (current !== manifestText) stale.push("manifest.js");
  } else {
    write(manifestPath, manifestText);
  }

  if (checkOnly) {
    if (stale.length) {
      console.error("产物与 xlsx 不一致：" + stale.join("、"));
      process.exitCode = 1;
      return;
    }
    console.log(`校验通过：${entries.length} 份产物与 xlsx 一致`);
  } else {
    console.log(`完成：${entries.length} 份，生成时间 ${generatedAt}`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
