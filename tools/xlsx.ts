/**
 * 零依赖 xlsx 读写层（仅用 Node 标准库）。
 *
 * 与 Python 版 generate_data.py 的语义对齐：
 *   - xlsx 的单元格位置由 <c r="C5"> 决定，不由 <c> 出现顺序决定；
 *   - Excel 会省略空单元格，读回时按列号补齐，避免后续列整体左移；
 *   - 每个 <row> 保留其原始 Excel 行号，报错时能定位到真实行。
 *
 * XML 解析只实现本仓库 xlsx 需要的子集（元素、属性、实体、文本），
 * 不引入任何第三方运行时依赖。
 */

import * as zlib from "node:zlib";

// ---------------------------------------------------------------------------
// XML 最小解析
// ---------------------------------------------------------------------------

/** ElementTree 会做的实体解码；这里对齐常用五个实体与数值字符引用。 */
export function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, code: string) => {
    switch (code) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return '"';
      case "apos": return "'";
      default: {
        const point = code.startsWith("#x")
          ? Number.parseInt(code.slice(2), 16)
          : Number.parseInt(code.slice(1), 10);
        return Number.isFinite(point) ? String.fromCodePoint(point) : "";
      }
    }
  });
}

export interface XmlAttrs {
  [name: string]: string;
}

/** 从起始标签的属性文本中取属性；同时支持双引号与单引号。 */
export function parseAttrs(text: string): XmlAttrs {
  const out: XmlAttrs = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    out[m[1]] = decodeXmlEntities(m[2] ?? m[3] ?? "");
  }
  return out;
}

export interface XmlElement {
  tag: string;
  attrs: XmlAttrs;
  content: string;
  selfClosing: boolean;
}

/**
 * 扫描同名元素，支持命名空间前缀（m:row / row）与自闭合标签。
 * name 必须是纯标识符（调用方传入的是受控的局部名）。
 */
export function scanElements(xml: string, name: string): XmlElement[] {
  const local = `(?:[\\w.-]+:)?${name}`;
  const re = new RegExp(`<(${local})\\b([^>]*?)/>|<(${local})\\b([^>]*?)>([\\s\\S]*?)<\\/${local}\\s*>`, "g");
  const out: XmlElement[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    if (m[1] !== undefined) {
      out.push({ tag: m[1], attrs: parseAttrs(m[2] ?? ""), content: "", selfClosing: true });
    } else {
      out.push({ tag: m[3] ?? "", attrs: parseAttrs(m[4] ?? ""), content: m[5] ?? "", selfClosing: false });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// ZIP 读取（xlsx 本质是 ZIP 包）
// ---------------------------------------------------------------------------

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

function findEocd(buf: Buffer): number {
  // EOCD 固定 22 字节，注释最长 65535 字节。
  const floor = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  throw new Error("不是有效的 xlsx：找不到 ZIP 结束记录");
}

export interface ZipEntries {
  get(name: string): Buffer | undefined;
  names(): string[];
}

/** 解析 ZIP 中央目录并解压各条目；stored(0) 与 deflate(8) 都支持。 */
export function readZipEntries(buf: Buffer): ZipEntries {
  const eocd = findEocd(buf);
  const count = buf.readUInt16LE(eocd + 10);
  let cursor = buf.readUInt32LE(eocd + 16);
  const map = new Map<string, Buffer>();

  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(cursor) !== CENTRAL_SIG) {
      throw new Error("ZIP 中央目录损坏");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");

    if (buf.readUInt32LE(localOffset) !== LOCAL_SIG) {
      throw new Error(`ZIP 条目 ${name} 的本地头损坏`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const packed = buf.subarray(dataStart, dataStart + compressedSize);

    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(packed);
    } else if (method === 8) {
      data = zlib.inflateRawSync(packed);
    } else {
      throw new Error(`不支持的 ZIP 压缩方法 ${method}（${name}）`);
    }
    map.set(name, data);
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return {
    get: (name: string) => map.get(name),
    names: () => [...map.keys()],
  };
}

// ---------------------------------------------------------------------------
// ZIP 写入（仅供测试合成最小 xlsx 使用）
// ---------------------------------------------------------------------------

/** 写出一个最小 ZIP：本地头 + deflate 数据 + 中央目录 + EOCD。 */
export function writeZipBytes(files: ReadonlyArray<readonly [string, string]>): Buffer {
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

// ---------------------------------------------------------------------------
// 工作表读取
// ---------------------------------------------------------------------------

/** 从单元格引用（如 "C5"）取 0 起的列下标；没有列字母时返回 null。 */
export function columnIndex(ref: string): number | null {
  const match = /^([A-Za-z]+)/.exec(ref ?? "");
  if (!match) return null;
  let index = 0;
  for (const ch of match[1].toUpperCase()) {
    index = index * 26 + (ch.charCodeAt(0) - 64);
  }
  return index - 1;
}

function cellText(attrs: XmlAttrs, content: string, shared: string[] | null): string {
  const type = attrs["t"];
  if (type === "inlineStr") {
    return scanElements(content, "t").map((node) => decodeXmlEntities(node.content)).join("");
  }
  const value = scanElements(content, "v")[0];
  const raw = value ? decodeXmlEntities(value.content) : "";
  if (type === "s") {
    // 共享字符串：<v> 里放的是 xl/sharedStrings.xml 的下标，不是文本本身。
    if (!shared) {
      throw new Error("单元格引用了共享字符串，但工作簿里没有 xl/sharedStrings.xml");
    }
    const index = Number(raw);
    if (!Number.isInteger(index) || index < 0 || index >= shared.length) {
      throw new Error(`共享字符串下标 ${raw} 超出范围（共 ${shared.length} 条）`);
    }
    return shared[index];
  }
  return raw;
}

/**
 * 解析 xl/sharedStrings.xml：Excel 打开另存为后的默认文本存储方式。
 * 每个 <si> 一条；富文本 <si><r><t>…</t></r></si> 按出现顺序拼接。
 */
export function readSharedStrings(xml: string): string[] {
  return scanElements(xml, "si").map((si) =>
    scanElements(si.content, "t").map((t) => decodeXmlEntities(t.content)).join(""),
  );
}

export class SheetData {
  constructor(
    readonly name: string,
    readonly rows: string[][],
    private readonly rowNumbers: number[],
  ) {}

  /** 第 index 行（0 基）对应的 Excel 行号；越界时退回 1 基序号。 */
  excelRow(index: number): number {
    if (index >= 0 && index < this.rowNumbers.length) return this.rowNumbers[index];
    return index + 1;
  }
}

/** 把一张工作表读成按列号对齐的表格。 */
export function readSheet(xml: string, name: string, shared: string[] | null = null): SheetData {
  const sheetBody = scanElements(xml, "sheetData")[0]?.content ?? "";
  const rowNodes = scanElements(sheetBody, "row");
  const cellsByRow: Array<Map<number, string>> = [];
  const rowNumbers: number[] = [];
  let width = 0;
  let expected = 1;

  for (const rowNode of rowNodes) {
    const raw = rowNode.attrs["r"];
    const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
    const excelRow = Number.isFinite(parsed) ? parsed : expected;
    expected = excelRow + 1;
    rowNumbers.push(excelRow);

    const cells = new Map<number, string>();
    let cursor = 0;
    for (const cell of scanElements(rowNode.content, "c")) {
      const fromRef = columnIndex(cell.attrs["r"] ?? "");
      const index = fromRef === null ? cursor : fromRef;
      cursor = index + 1;
      cells.set(index, cellText(cell.attrs, cell.content, shared));
      width = Math.max(width, index + 1);
    }
    cellsByRow.push(cells);
  }

  // 所有行补齐到同一宽度，保证列下标在行与行之间一致。
  const rows = cellsByRow.map((cells) =>
    Array.from({ length: width }, (_, i) => cells.get(i) ?? ""),
  );
  return new SheetData(name, rows, rowNumbers);
}
