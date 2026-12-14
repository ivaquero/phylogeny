# phylogeny

8 份系统发育导图（Excel）的离线重绘与结构核对页面。零依赖、零构建：用浏览器直接打开 `trees.html` 即可。

## 目录

- `*.xlsx` — 源数据，每份含 4 张表：`diagram`（统计）、`node`、`relation`、`layout`
- `data/schema.js` — **手写的契约真源**：版本、字段名与顺序、必需/可选列、Excel 表头映射
- `tools/generate_data.py` — 导出脚本，仅用 Python 3.8+ 标准库
- `data/*.js` — 生成物（`data/<key>.js` 为节点数据，`data/manifest.js` 为清单），浏览器按文件懒加载
- `theme.css` — **主题变量真源**：颜色、字体、阴影；页面样式与画布绘制共用
- `trees.html` — 界面（内联结构与脚本，外链 `theme.css`）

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
  T["theme.css<br/>主题变量真源"] --> E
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

`schema.js` 的四个字段：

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
- 画布绘制由 `trees.html` 的 `readTheme()` 读取同一批变量，`--canvas-*` 一组专供 Canvas 使用。

改动配色只需编辑 `theme.css`，不必触碰 `trees.html`。若 `theme.css` 缺失，页面会用内置兜底色继续工作，同时在状态栏给出明确提示，不会静默失色。

## 核对表

「核对表」视图会在浏览器端逐份重新载入数据并独立统计节点数、边数、根数、环数、深度与无文字节点数，再与 `manifest.stats` 逐项对比。出现差异时列出差异明细，而非只展示清单里的结论。

`推断端点` 与 `未连线` 两列来自生成器的 `diagram` 表与 `relation.needs_review` 标记；浏览器端无法从节点行还原，因此不参与独立重算，界面中已明确标注。
