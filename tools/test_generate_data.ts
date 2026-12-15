#!/usr/bin/env node
/**
 * tools/generate_data.ts 的最小测试集（node:test + node:assert）。
 * 只读标准库，不引入任何第三方运行时依赖。用法（在仓库根目录）：
 *     pnpm test
 *     node --test tools/test_generate_data.js
 */

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import * as zlib from "node:zlib";
import { decodeXmlEntities, readSheet, readSharedStrings } from "./xlsx";
import {
  bankersRound,
  buildRow,
  buildTree,
  readSchema,
  countCycles,
  indexByHeader,
  number,
  render,
  renderTreeJs,
  validate,
  type Payload,
  type Entry,
  type Schema,
  type Row,
} from "./generate_data";

const ROOT = path.resolve(__dirname, "..");
const REAL_SCHEMA = readSchema(path.join(ROOT, "data", "schema.js"));

// ---------------------------------------------------------------------------
// 合成 xlsx：生成器只按工作表名定位，构造最小可读结构即可。
// ---------------------------------------------------------------------------

const NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

// ZIP 签名与 tools/xlsx.ts 读取端一致；写入仅测试合成 xlsx 需要。
const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

/** 写出一个最小 ZIP：本地头 + deflate 数据 + 中央目录 + EOCD。 */
function writeZipBytes(files: ReadonlyArray<readonly [string, string]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const [name, text] of files) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = zlib.deflateRawSync(Buffer.from(text, "utf8"));
    const crc = zlib.crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(20, 4);        // 解压所需版本
    local.writeUInt16LE(0, 6);         // 标志位
    local.writeUInt16LE(8, 8);         // deflate
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(Buffer.byteLength(text, "utf8"), 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIG, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(Buffer.byteLength(text, "utf8"), 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }

  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, ...centrals, eocd]);
}

function colLetter(index: number): string {
  let n = index + 1;
  let name = "";
  while (n) {
    const rem = (n - 1) % 26;
    n = Math.floor((n - 1) / 26);
    name = String.fromCharCode(65 + rem) + name;
  }
  return name;
}

/** rows 里用 null 表示「这个单元格不存在」（Excel 会省略空单元格）。 */
function sheetXml(
  rows: ReadonlyArray<ReadonlyArray<string | number | null>>,
  encode: (value: string | number, ref: string) => string,
): string {
  const parts = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    `<worksheet xmlns="${NS_MAIN}"><sheetData>`,
  ];
  rows.forEach((row, r) => {
    parts.push(`<row r="${r + 1}">`);
    row.forEach((value, c) => {
      if (value === null) return; // 被省略的单元格：<c> 元素不存在
      parts.push(encode(value, `${colLetter(c)}${r + 1}`));
    });
    parts.push("</row>");
  });
  parts.push("</sheetData></worksheet>");
  return parts.join("");
}

/** 文本内联在单元格里（程序生成 xlsx 的常见形态）。 */
function inlineCell(value: string | number, ref: string): string {
  if (typeof value === "string") {
    return `<c r="${ref}" t="inlineStr"><is><t>${xmlEscape(value)}</t></is></c>`;
  }
  return `<c r="${ref}"><v>${value}</v></c>`;
}

/** 文本统一放进工作簿级的共享字符串表，单元格只写下标（Excel 另存为的形态）。 */
function sharedCellFactory(strings: string[], indexOf: Map<string, number>) {
  return (value: string | number, ref: string): string => {
    if (typeof value === "number") return `<c r="${ref}"><v>${value}</v></c>`;
    let at = indexOf.get(value);
    if (at === undefined) {
      at = strings.length;
      strings.push(value);
      indexOf.set(value, at);
    }
    return `<c r="${ref}" t="s"><v>${at}</v></c>`;
  };
}

/** 把文本转成 XML 安全文本（测试里只有少量特殊字符）。 */
function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** 写出只含指定工作表的最小 xlsx，返回字节。 */
function writeXlsx(
  sheets: Record<string, ReadonlyArray<ReadonlyArray<string | number | null>>>,
  mode: "inline" | "shared" = "inline",
): Buffer {
  const names = Object.keys(sheets);
  const overrides = names
    .map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join("");
  const sharedStrings: string[] = [];
  const sharedIndex = new Map<string, number>();
  const encode = mode === "shared" ? sharedCellFactory(sharedStrings, sharedIndex) : inlineCell;
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    overrides +
    (mode === "shared"
      ? '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'
      : "") +
    "</Types>";
  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/>` +
    "</Relationships>";
  const sheetTags = names
    .map((name, i) => `<sheet name="${xmlEscape(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join("");
  const workbook =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><sheets>${sheetTags}</sheets></workbook>`;
  const relTags = names
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="${NS_REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
    .join("");
  const workbookRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    relTags +
    (mode === "shared"
      ? `<Relationship Id="rId${names.length + 1}" Type="${NS_REL}/sharedStrings" Target="sharedStrings.xml"/>`
      : "") +
    "</Relationships>";

  const files: Array<[string, string]> = [
    ["[Content_Types].xml", contentTypes],
    ["_rels/.rels", rootRels],
    ["xl/workbook.xml", workbook],
    ["xl/_rels/workbook.xml.rels", workbookRels],
  ];
  names.forEach((name, i) => {
    files.push([`xl/worksheets/sheet${i + 1}.xml`, sheetXml(sheets[name], encode)]);
  });
  if (mode === "shared") {
    const items = sharedStrings
      .map((text) => `<si><t>${xmlEscape(text)}</t></si>`)
      .join("");
    files.push([
      "xl/sharedStrings.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="${NS_MAIN}" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">${items}</sst>`,
    ]);
  }
  return writeZipBytes(files);
}

const NODE_COLS = ["node_id", "name", "other_text", "fill"];
const REL_COLS = [
  "source_id", "target_id", "source_name", "target_name",
  "type", "needs_review", "review_reason",
];
const LAYOUT_COLS = ["node_id", "x", "y", "w", "h"];
const DIAGRAM_COLS = [
  "nodes", "tree_edges", "roots", "cycles", "textless_nodes",
  "inferred_endpoints", "unlinked_lines", "max_depth", "tree_ok",
];

type AnyRow = Array<string | number | null>;

function treeSheets(
  nodes: AnyRow[],
  relations: AnyRow[],
  layout: AnyRow[],
  diagram: AnyRow | null = null,
): Record<string, AnyRow[]> {
  const dia = diagram ?? [nodes.length, nodes.length - 1, 1, 0, 0, 0, 0, 1, 1];
  return {
    node: [NODE_COLS, ...nodes],
    relation: [REL_COLS, ...relations],
    layout: [LAYOUT_COLS, ...layout],
    diagram: [DIAGRAM_COLS, dia],
  };
}

const SIMPLE_NODES: AnyRow[] = [["n1", "Root", "根", ""], ["n2", "Child", "子", ""]];
const SIMPLE_RELATIONS: AnyRow[] = [["n1", "n2", "Root", "Child", "父子关系", "0", ""]];
const SIMPLE_LAYOUT: AnyRow[] = [["n1", 0, 0, 60, 20], ["n2", 100, 0, 60, 20]];

function tmpXlsx(bytes: Buffer, name = "t.xlsx"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phylogeny-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

function build(sheets: Record<string, AnyRow[]>, name = "t.xlsx"): [Payload, Entry] {
  return buildTree("k", "K", tmpXlsx(writeXlsx(sheets), name), REAL_SCHEMA);
}

function throwsWith(fn: () => unknown, fragment: string): void {
  assert.throws(fn, (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    assert.ok(msg.includes(fragment), `期望错误含「${fragment}」，实际：${msg}`);
    return true;
  });
}

// ---------------------------------------------------------------------------

test("columnIndex：列下标只能来自引用，不能来自出现顺序", () => {
  // 通过 readSheet 间接验证（columnIndex 来自 xlsx 层）
  const mk = (body: string) => readSheet(`<worksheet><sheetData>${body}</sheetData></worksheet>`, "s");
  const text = (ref: string, value: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
  assert.deepEqual(mk(`<row r="1">${text("A1", "a")}${text("C1", "c")}</row>`).rows[0], ["a", "", "c"]);
  // AA=26、AB=27、BA=52（0 起），故总宽 53，值落在末三列。
  const wide = mk(`<row r="1">${text("AA1", "aa")}${text("AB1", "ab")}${text("BA1", "ba")}</row>`).rows[0];
  assert.equal(wide.length, 53);
  assert.equal(wide[26], "aa");
  assert.equal(wide[27], "ab");
  assert.equal(wide[52], "ba");
  assert.deepEqual(wide.slice(0, 26), Array.from({ length: 26 }, () => ""));
});

test("readSheet：空缺单元格不移动后续列，保留真实行号", () => {
  const mk = (body: string) => readSheet(`<worksheet><sheetData>${body}</sheetData></worksheet>`, "s");
  const text = (ref: string, value: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
  let sheet = mk(`<row r="1">${text("A1", "a")}${text("C1", "c")}</row><row r="2">${text("A2", "x")}</row>`);
  assert.deepEqual(sheet.rows[0], ["a", "", "c"]);
  assert.deepEqual(sheet.rows[1], ["x", "", ""]);
  sheet = mk(`<row r="1">${text("A1", "a")}${text("B1", "b")}${text("D1", "d")}</row>`);
  assert.deepEqual(sheet.rows[0], ["a", "b", "", "d"]);
  sheet = mk(`<row r="1">${text("A1", "a")}</row><row r="5">${text("A5", "e")}</row>`);
  assert.equal(sheet.excelRow(0), 1);
  assert.equal(sheet.excelRow(1), 5);
  sheet = mk(`<row r="1">${text("A1", "a")}<c t="inlineStr"><is><t>b</t></is></c></row>`);
  assert.deepEqual(sheet.rows[0], ["a", "b"]);
  sheet = mk(`<row r="1">${text("A1", "a")}</row><row r="2">${text("A2", "x")}${text("C2", "z")}</row>`);
  assert.equal(sheet.rows[0].length, sheet.rows[1].length);
});

test("readSharedStrings：解析 si/t、实体解码与富文本拼接", () => {
  const xml = `<sst xmlns="${NS_MAIN}" count="3" uniqueCount="3">` +
    "<si><t>Root</t></si>" +
    "<si><t>A &amp; B</t></si>" +
    "<si><r><t>富</t></r><r><t>文本</t></r></si>" +
    "</sst>";
  assert.deepEqual(readSharedStrings(xml), ["Root", "A & B", "富文本"]);
  assert.deepEqual(readSharedStrings("<sst></sst>"), []);
});

test("readSheet：sharedStrings 下标还原为文本（Excel 另存为形态）", () => {
  const shared = ["node_id", "name", "n1", "Root"];
  const cell = (ref: string, i: number) => `<c r="${ref}" t="s"><v>${i}</v></c>`;
  const mk = (body: string) =>
    readSheet(`<worksheet><sheetData>${body}</sheetData></worksheet>`, "s", shared);
  const sheet = mk(
    `<row r="1">${cell("A1", 0)}${cell("B1", 1)}</row>` +
    `<row r="2">${cell("A2", 2)}${cell("B2", 3)}</row>`,
  );
  assert.deepEqual(sheet.rows[0], ["node_id", "name"]);
  assert.deepEqual(sheet.rows[1], ["n1", "Root"]);
  // 引用了共享字符串却没有 sharedStrings.xml：报明确错误，不静默读成下标
  throwsWith(
    () => readSheet(`<worksheet><sheetData><row r="1">${cell("A1", 0)}</row></sheetData></worksheet>`, "s"),
    "没有 xl/sharedStrings.xml",
  );
  throwsWith(() => mk(`<row r="1">${cell("A1", 99)}</row>`), "超出范围");
});

test("buildTree：sharedStrings 风格 xlsx 与 inline 产物一致", () => {
  const sheets = treeSheets(SIMPLE_NODES, SIMPLE_RELATIONS, SIMPLE_LAYOUT);
  const inlinePath = tmpXlsx(writeXlsx(sheets, "inline"), "inline.xlsx");
  const sharedPath = tmpXlsx(writeXlsx(sheets, "shared"), "shared.xlsx");
  const [inlinePayload] = buildTree("k", "K", inlinePath, REAL_SCHEMA);
  const [sharedPayload] = buildTree("k", "K", sharedPath, REAL_SCHEMA);
  assert.deepEqual(sharedPayload, inlinePayload);
  // 回归：文本列必须是真实名称，而不是共享字符串的下标
  assert.equal(sharedPayload.n[0][1], "Root");
  assert.equal(sharedPayload.n[1][1], "Child");
});

test("indexByHeader：表头映射到绝对列、重名与空表都报错", () => {
  assert.deepEqual(indexByHeader([["a", "", "c"]]), { a: 0, c: 2 });
  throwsWith(() => indexByHeader([["a", "b", "a"]]), "重复");
  throwsWith(() => indexByHeader([]), "空工作表");
});

test("number：缺失或非法数值都报错", () => {
  assert.equal(number(["7"], { x: 0 }, "x", "w"), 7);
  throwsWith(() => number([""], { x: 0 }, "x", "w"), "为空");
  throwsWith(() => number(["abc"], { x: 0 }, "x", "w"), "不是数字");
});

test("render：字节风格与 Python 版一致", () => {
  assert.equal(render("a"), '"a"');
  assert.equal(render(1), "1");
  assert.equal(render(true), "true");
  assert.equal(render(null), "null");
  assert.equal(render({}), "{}");
  assert.equal(render([]), "[]");
  assert.equal(render({ a: 1 }), '{ "a": 1 }');
  assert.equal(render({ a: [1, 2] }), '{ "a": [1, 2] }');
  assert.equal(render([{ a: 1 }]), '[{ "a": 1 }]');
  assert.equal(render("根"), '"根"');
});

test("buildRow：字段顺序与可选列省略", () => {
  const s1 = { nodeFields: ["id", "name", "fill"], optionalFields: ["fill"] } as unknown as Schema;
  assert.deepEqual(buildRow(s1, { id: "a", name: "b", fill: "" }), ["a", "b"]);
  assert.deepEqual(buildRow(s1, { id: "a", name: "b", fill: "#ffffff" }), ["a", "b", "#ffffff"]);
  const s2 = { nodeFields: ["id", "name", "parentIndex"], optionalFields: [] } as unknown as Schema;
  assert.deepEqual(buildRow(s2, { parentIndex: -1, name: "n", id: "x" }), ["x", "n", -1]);
});

test("readSchema：非法契约被拒绝，requiredFields 默认推导", () => {
  const base: Record<string, unknown> = {
    version: 1,
    nodeFields: ["id", "name"],
    requiredFields: ["id", "name"],
    optionalFields: [],
    sources: { node: {}, layout: {}, relation: {}, diagram: {} },
  };
  const writeSchema = (obj: unknown): string => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sch-")), "schema.js");
    fs.writeFileSync(file, "window.TREE_SCHEMA = " + JSON.stringify(obj) + ";", "utf8");
    return file;
  };
  assert.equal(readSchema(writeSchema(base)).version, 1);
  const bad1 = { ...base, nodeFields: ["id", "fill", "name"], optionalFields: ["fill"] };
  throwsWith(() => readSchema(writeSchema(bad1)), "末尾");
  throwsWith(() => readSchema(writeSchema({ ...base, optionalFields: ["nope"] })), "不在 nodeFields");
  const noSources = { ...base }; delete noSources.sources;
  throwsWith(() => readSchema(writeSchema(noSources)), "sources");
  const noVersion = { ...base }; delete noVersion.version;
  throwsWith(() => readSchema(writeSchema(noVersion)), "version");
  const noRequired: Record<string, unknown> = {
    version: 1,
    nodeFields: ["id", "name", "fill"],
    optionalFields: ["fill"],
    sources: { node: {}, layout: {}, relation: {}, diagram: {} },
  };
  assert.deepEqual(readSchema(writeSchema(noRequired)).requiredFields, ["id", "name"]);
});

test("countCycles：环按个数计，一个环不重复", () => {
  const count = (parents: number[]) => countCycles(parents.map((p, i) => [i, p] as Row), 1);
  assert.equal(count([-1, 0, 0, 1]), 0);
  assert.equal(count([-1, 1]), 1);
  assert.equal(count([-1, 2, 1]), 1);
  assert.equal(count([-1, 2, 3, 1]), 1);
  assert.equal(count([-1, 1, -1, 3, 3]), 2);
  assert.equal(count([-1, 2, 3, 2]), 1);
  assert.equal(count([-1, 9]), 0);
});

test("PhyCore.countCycles：前后端共用的环扫描（含 members / ring）", () => {
  const core = (globalThis as unknown as { PhyCore: { countCycles<T>(n: readonly T[], p: (x: T) => T | null): { count: number; ring: Map<T, number>; members: T[] } } }).PhyCore;
  assert.ok(core, "core.js 应挂到 globalThis.PhyCore");

  // 节点用字符串对象身份：2↔3 成环，4 汇入该环，0 是根
  const nodes = ["r", "a", "b", "c", "tail"];
  const parent = new Map<string, string | null>([
    ["r", null], ["a", "r"], ["b", "c"], ["c", "b"], ["tail", "b"],
  ]);
  const scan = core.countCycles(nodes, (n) => parent.get(n) ?? null);
  assert.equal(scan.count, 1);
  assert.deepEqual(scan.members.sort(), ["b", "c"]);
  assert.ok(scan.ring.get("b")! >= 0);
  assert.ok(scan.ring.get("c")! >= 0);
  assert.equal(scan.ring.get("tail")!, scan.ring.get("b")!, "汇入环的尾巴归属同一环编号");
  assert.equal(scan.ring.get("r")!, -1, "无环路径标 -1");

  const tree = core.countCycles(["r", "a", "b"], (n) => (n === "r" ? null : "r"));
  assert.equal(tree.count, 0);
  assert.deepEqual(tree.members, []);

  // 越界父引用按断链处理，不抛错
  const broken = core.countCycles(["r", "x"], (n) => (n === "r" ? null : "ghost"));
  assert.equal(broken.count, 0);
});

test("bankersRound：银行家舍入锁定产物口径", () => {
  assert.equal(bankersRound(0.5), 0);
  assert.equal(bankersRound(1.5), 2);
  assert.equal(bankersRound(2.5), 2);
  assert.equal(bankersRound(-0.5), 0);
  assert.equal(bankersRound(2.4), 2);
  assert.equal(bankersRound(2.6), 3);
});

test("PhyCore.isHexColor：只接受 6/8 位 hex", () => {
  assert.ok(PhyCore.isHexColor("#a1b2c3"));
  assert.ok(PhyCore.isHexColor("#A1B2C3D4"));
  for (const bad of ["", "a1b2c3", "#abc", "#gghhii", "red", "#a1b2c3d4e5"]) {
    assert.equal(PhyCore.isHexColor(bad), false, bad);
  }
});

test("decodeXmlEntities：越界码点被忽略而不是抛 RangeError", () => {
  assert.equal(decodeXmlEntities("&#x110000;"), "");
  assert.equal(decodeXmlEntities("&#x42;&#65;"), "BA");
});

test("buildTree：合法树与逐项显式校验", () => {
  const [payload, entry] = build(treeSheets(SIMPLE_NODES, SIMPLE_RELATIONS, SIMPLE_LAYOUT));
  assert.deepEqual(payload.n, [
    ["n1", "Root", "根", -1, 0, 0, 60, 20],
    ["n2", "Child", "子", 0, 100, 0, 60, 20],
  ]);
  assert.equal(entry.stats["nodes"], 2);
  assert.equal(entry.root, "n1");
  validate("k", payload, entry, REAL_SCHEMA);
});

test("validate：非法 parentIndex 给出结构化报错，不抛 TypeError", () => {
  const [payload, entry] = build(treeSheets(SIMPLE_NODES, SIMPLE_RELATIONS, SIMPLE_LAYOUT));
  const outOfRange = { n: payload.n.map((r) => r.slice()), i: payload.i };
  outOfRange.n[1][3] = 99;
  throwsWith(() => validate("k", outOfRange, entry, REAL_SCHEMA), "parentIndex=99 越界");
  const wrongType = { n: payload.n.map((r) => r.slice()), i: payload.i };
  wrongType.n[1][3] = "oops";
  throwsWith(() => validate("k", wrongType, entry, REAL_SCHEMA), "parentIndex=oops 越界");
});

test("buildTree：重复 id / 多父 / 缺表 / 非法颜色等显式报错", () => {
  throwsWith(() => build(treeSheets(
    [["n1", "A", "", ""], ["n1", "B", "", ""]], [], [["n1", 0, 0, 60, 20]],
  )), "重复");

  throwsWith(() => build(treeSheets(
    [["n1", "A", "", ""]], [], [["n1", 0, 0, 60, 20], ["n1", 5, 5, 60, 20]],
  )), "重复");

  throwsWith(() => build(treeSheets(
    [...SIMPLE_NODES, ["n3", "Other", "", ""]],
    [...SIMPLE_RELATIONS, ["n3", "n2", "Other", "Child", "父子关系", "0", ""]],
    [...SIMPLE_LAYOUT, ["n3", 200, 0, 60, 20]],
  )), "父节点");

  throwsWith(() => build(treeSheets(
    SIMPLE_NODES, [["nX", "n2", "Ghost", "Child", "父子关系", "0", ""]], SIMPLE_LAYOUT,
  )), "不在 node 表中");

  throwsWith(() => build(treeSheets(
    [["n1", "A", "", "red;background:url(x)"]], [], [["n1", 0, 0, 60, 20]],
  )), "hex");

  const twoDiagram = treeSheets(SIMPLE_NODES, SIMPLE_RELATIONS, SIMPLE_LAYOUT);
  twoDiagram["diagram"].push([1, 1, 1, 0, 0, 0, 0, 1, 1]);
  throwsWith(() => build(twoDiagram), "diagram");

  throwsWith(() => build(treeSheets(SIMPLE_NODES, SIMPLE_RELATIONS, [["n1", 0, 0, 60, 20]])), "layout");

  const [payload] = build(treeSheets(
    [["n1", "Root", null, "#112233"], ["n2", "Child", "子", ""]], SIMPLE_RELATIONS, SIMPLE_LAYOUT,
  ));
  assert.equal(payload.n[0][2], "");
  assert.equal(payload.n[0][8], "#112233");

  throwsWith(() => build(treeSheets(
    SIMPLE_NODES, SIMPLE_RELATIONS, [["n1", "", 0, 60, 20], ["n2", 100, 0, 60, 20]],
  )), "为空");

  throwsWith(() => build(treeSheets(
    SIMPLE_NODES, SIMPLE_RELATIONS, [["n1", "abc", 0, 60, 20], ["n2", 100, 0, 60, 20]],
  )), "不是数字");

  const missingStat = treeSheets(SIMPLE_NODES, SIMPLE_RELATIONS, SIMPLE_LAYOUT);
  missingStat["diagram"][1] = [1, 1, 1, 0, 0, 0, 0, 1];
  throwsWith(() => build(missingStat), "缺少统计项");

  throwsWith(() => build(treeSheets([["", "A", "", ""]], [], [["n1", 0, 0, 60, 20]])), "node_id 为空");
  throwsWith(() => build(treeSheets(
    SIMPLE_NODES, [["n1", "", "Root", "Child", "父子关系", "0", ""]], SIMPLE_LAYOUT,
  )), "缺少端点");
  throwsWith(() => build(treeSheets(
    [["n1", "A", "", ""], ["n1", "B", "", ""]], [], [["n1", 0, 0, 60, 20]],
  )), "第 3 行");

  const badSchema = JSON.parse(JSON.stringify(REAL_SCHEMA)) as Schema;
  badSchema.sources["node"]["fill"] = "colour";
  throwsWith(
    () => buildTree("k", "K", tmpXlsx(writeXlsx(treeSheets(SIMPLE_NODES, SIMPLE_RELATIONS, SIMPLE_LAYOUT)), "m.xlsx"), badSchema),
    "缺少表头列",
  );
});

test("renderTreeJs：产物外形", () => {
  const text = renderTreeJs("k", { n: [["a"]], i: [] });
  assert.ok(text.startsWith("window.OD_TREE_DATA = window.OD_TREE_DATA || {}; "));
  assert.ok(text.includes('window.OD_TREE_DATA["k"] = '));
  assert.ok(text.endsWith("\n"));
});
