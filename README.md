# phylogeny

8 份系统发育导图（Excel）的离线重绘与结构核对页面。零依赖、零构建：用浏览器直接打开 `trees.html` 即可。

## 目录

- `*.xlsx` — 源数据，每份含 4 张表：`diagram`（统计）、`node`、`relation`、`layout`
- `data/schema.js` — **手写的契约真源**：版本、字段名与顺序、可选列
- `tools/generate_data.py` — 导出脚本，仅用 Python 3.8+ 标准库
- `data/*.js` — 生成物（`data/<key>.js` 为节点数据，`data/manifest.js` 为清单），浏览器按文件懒加载
- `trees.html` — 单文件界面（内联 CSS/JS）

## 重新生成

```bash
python tools/generate_data.py
```

只校验、不写文件；现有产物与 Excel 不一致时退出码为 1，可直接用于 CI 或提交前检查：

```bash
python tools/generate_data.py --check
```

固定时间戳以便逐字节复现：

```bash
python tools/generate_data.py --generated-at "2026-11-29 18:17"
```

脚本会交叉校验每棵树的根数、边数、深度、无文字节点数、环与可达性，并逐项与 `diagram` 表比对；不一致即终止，不写出半成品。

## 数据流

```mermaid
flowchart LR
  A["*.xlsx<br/>diagram / node / relation / layout"] --> B["tools/generate_data.py"]
  S["data/schema.js<br/>手写契约真源"] --> B
  S --> E["trees.html"]
  B --> C["data/*.js<br/>n + i"]
  B --> D["data/manifest.js<br/>version + schema 副本 + stats"]
  C --> E
  D --> E
```

## 数据契约

契约的唯一真源是 `data/schema.js`；`manifest.js` 里的 `schema` 是生成器复制的副本，页面加载时会校验两者一致，不一致直接报错，不会静默错乱。

| 下标 | 字段 | 含义 |
|---:|---|---|
| 0 | `id` | 节点 ID（字符串） |
| 1 | `name` | 名称 |
| 2 | `other` | 附注 |
| 3 | `parentIndex` | 父节点在 `n` 中的下标；`-1` 表示根 |
| 4–7 | `x` / `y` / `w` / `h` | 坐标与尺寸，取整后写入 |
| 8 | `fill` | 可选列，8 位 hex 颜色 |

`optionalFields` 里的列可缺省，且必须位于字段表末尾，因此行长为 8 或 9。父关系只取 `relation` 表中以「父子」开头的行；坐标取自 `layout` 表；取整沿用历史口径 `round()`（银行家舍入），不要改成 `floor(v + 0.5)`。

生成器读 Excel 时一律按**表头名**定位列，表头改名会立刻报错而不是静默错位。版本不匹配、字段契约不符、行长越界、父子成环或断链，页面与脚本都会显式拒绝。

## 核对表

「核对表」视图会在浏览器端逐份重新载入数据并独立统计节点数、边数、根数、环数、深度与无文字节点数，再与 `manifest.stats` 逐项对比。出现差异时列出差异明细，而非只展示清单里的结论。

`推断端点` 与 `未连线` 两列来自生成器的 `diagram` 表与 `relation.needs_review` 标记；浏览器端无法从节点行还原，因此不参与独立重算，界面中已明确标注。
