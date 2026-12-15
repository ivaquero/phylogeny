# phylogeny

8 份系统发育导图（Excel）的离线重绘与结构核对页面。源码全为 TypeScript，用 pnpm 管理；浏览器直接打开 `trees.html` 即可（需先构建一次，见下）。运行时零依赖：生成脚本只用 Node 标准库，页面无框架。

## 环境

- Node.js ≥ 22.2（测试合成 xlsx 用到 `zlib.crc32`）、pnpm ≥ 12（本仓库锁定 `pnpm@12.29.0`）；约束见 `package.json` 的 `engines`
- `typescript`、`@types/node`、`oxlint` 均为 devDependency，随 `pnpm install` 一起安装

```bash
pnpm install
pnpm build     # 编译全部 TS：tools/、data/schema.ts、src/core.ts、src/app.ts
```

## 目录

- `*.xlsx` — 源数据，每份含 4 张表：`diagram`（统计）、`node`、`relation`、`layout`
- `data/schema.ts` — **手写的契约真源**：版本、字段名与顺序、必需/可选列、Excel 表头映射（编译为 `data/schema.js`）
- `tools/generate_data.ts` — 导出脚本，仅用 Node 标准库（手写 ZIP/XML 读层）
- `tools/xlsx.ts` — 零依赖 xlsx 读取层（ZIP 中央目录 + 极简 XML 解析）
- `tools/test_generate_data.ts` — 最小测试集（node:test）
- `src/core.ts` — **前后端共用的纯逻辑**（环计数、颜色校验；编译为 `src/core.js`，两端都挂 `PhyCore`）
- `src/app.ts` — 浏览器端逻辑（编译为 `src/app.js`，由 `trees.html` 外链加载）
- `src/globals.d.ts` — 经典脚本共享的全局类型声明
- `data/*.js` — 生成物（`data/<key>.js` 为节点数据，`data/manifest.js` 为清单），浏览器按需懒加载
- `theme.css` — **主题变量真源**：颜色、字体、阴影；页面样式与画布绘制共用
- `trees.html` — 界面（结构内联，外链 `theme.css` 与 `src/core.js`、`src/app.js`）

## 重新生成

```bash
pnpm gen
```

只校验、不写文件；现有产物与 Excel 不一致时退出码为 1，可直接用于 CI 或提交前检查（`.github/workflows/ci.yml` 已接入）：

```bash
pnpm check
```

固定时间戳以便逐字节复现：

```bash
node tools/generate_data.js --generated-at "2026-11-29 18:17"
```

跑测试与静态检查：

```bash
pnpm test
pnpm lint
```

脚本会交叉校验每棵树的根数、边数、深度、无文字节点数、环数与可达性，并逐项与 `diagram` 表比对；不一致即终止，不写出半成品。此外还会拒绝这些「看起来能跑、其实可疑」的数据：id 重复、同一子节点有多条父关系、父 id 不在 `node` 表里、`diagram` 表不止一行统计、`fill` 不是 6/8 位 hex 颜色、`layout` 坐标缺失或不是数字、`diagram` 统计项不是整数、`node_id` 为空、父子关系缺端点、契约 `sources` 里映射的表头在表中不存在。报错一律给出 **Excel 原始行号**，便于直接回到表里定位。

xlsx 的列位置由单元格引用（`<c>` 的 `r` 属性，如 `C5`）决定，不是由单元格出现的顺序决定。Excel 会省略空单元格：若按出现顺序读，某行中间少一个单元格，该行之后的列就会整体左移、静默读错列。当前 8 份源数据共 14786 行实测无空缺单元格，但解析器不依赖这一前提。

## 数据流

```mermaid
flowchart LR
  A["*.xlsx<br/>diagram / node / relation / layout"] --> B["tools/generate_data.ts"]
  S["data/schema.ts<br/>手写契约真源"] --> B
  S --> E["trees.html"]
  B --> C["data/*.js<br/>n + i"]
  B --> D["data/manifest.js<br/>version + schema 副本 + stats"]
  C --> E
  D --> E
  T["theme.css<br/>主题变量真源"] --> E
```

## 数据契约

契约的唯一真源是 `data/schema.ts`（编译为 `data/schema.js`）；`manifest.js` 里的 `schema` 是生成器复制的副本，页面加载时会校验两者一致（`schema.js` 缺失，或 `nodeFields`/`requiredFields`/`optionalFields` 任一不一致，都直接报错），不会静默错乱。生成器与页面都读编译产物 `data/schema.js`（经典脚本，对象字面量可按 JSON 解析），两边从未各自维护字段清单。`schema.js` 必须保持为经典脚本（不含运行时 `import`/`export`/`require`），否则浏览器直接加载即崩；生成器读取时会拦截这类改动。

| 下标 | 字段 | 含义 |
|---:|---|---|
| 0 | `id` | 节点 ID（字符串） |
| 1 | `name` | 名称 |
| 2 | `other` | 附注 |
| 3 | `parentIndex` | 父节点在 `n` 中的下标；`-1` 表示根 |
| 4–7 | `x` / `y` / `w` / `h` | 坐标与尺寸，取整后写入 |
| 8 | `fill` | 可选列，6/8 位 hex 颜色 |

`schema.ts` 的四个字段：

| 字段 | 作用 |
|---|---|
| `version` | 数据格式版本；页面只接受与契约一致的版本 |
| `nodeFields` | 节点行的字段名与顺序，即上表的下标 |
| `requiredFields` | 渲染所需的必需字段；缺任一项页面直接报错 |
| `optionalFields` | 可缺省的字段，必须位于字段表末尾，因此行长为 8 或 9 |
| `sources` | Excel 表头名 → 契约字段的映射；生成器据此定位列，不再硬编码表头 |

生成器与页面读同一份契约：生成器按 `sources` 定位 Excel 列、按 `nodeFields` 拼装行、按 `requiredFields` 校验行长；页面按 `nodeFields` 建立字段下标映射。两侧都不再另存字段清单。

父关系只取 `relation` 表中以「父子」开头的行；坐标取自 `layout` 表；取整沿用历史口径 `round()`（银行家舍入），不要改成 `floor(v + 0.5)`。

版本不匹配、字段契约不符、行长越界、父子成环或断链，页面与脚本都会显式拒绝。

## 主题变量

`theme.css` 是颜色、字体、阴影的唯一来源，是纯声明文件，不含任何选择器规则。

- 页面样式用 `var(--token)` 引用；
- 画布绘制由 `src/app.ts` 的 `readTheme()` 读取同一批变量，`--canvas-*` 一组专供 Canvas 使用。

改动配色只需编辑 `theme.css`，不必触碰 `src/app.ts` 或 `trees.html`。

降级契约：本文件缺失即进入降级态，页面用**中性灰阶**继续工作并在状态栏告警。灰阶刻意不复制 `theme.css` 的设计色——复制会造出「改了主题、兜底色却悄悄留在旧值」的第二真源；灰阶则明确表达「这是降级态，不是设计稿」。

## 核对表

核对表需要全部 8 份数据才能重算，因此**按需载入**：首屏只加载当前这一棵树，切到「核对表」视图时才把其余 7 份读进来。

「核对表」视图会在浏览器端逐份重新载入数据并独立统计节点数、边数、根数、环数、深度与无文字节点数，再与 `manifest.stats` 逐项对比。出现差异时列出差异明细，而非只展示清单里的结论。

两个视图分工明确：**画布**在结构异常（无根、多根、成环、断链）时拒绝绘制并给出具体原因；**核对表**仍会照常独立重算，把差异逐项列出来。因此「环」这一列是真实指标——数据里若有环，这里会显示环数不符，而不是一句「无法重算」。

`推断端点` 与 `未连线` 两列来自生成器的 `diagram` 表与 `relation.needs_review` 标记；浏览器端无法从节点行还原，因此不参与独立重算，界面中已明确标注。
