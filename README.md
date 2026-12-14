# phylogeny

8 份系统发育导图（Excel）的离线重绘与结构核对页面。零依赖、零构建：用浏览器直接打开 `trees.html` 即可。

## 目录

- `*.xlsx` — 源数据，每份含 4 张表：`diagram`（统计）、`node`、`relation`、`layout`
- `tools/generate_data.py` — 导出脚本，仅用 Python 3.8+ 标准库
- `data/*.js` — 生成物，浏览器按文件懒加载
- `data/manifest.js` — 清单、统计与数据契约
- `trees.html` — 单文件界面（内联 CSS/JS）

## 重新生成

```bash
python tools/generate_data.py
```

固定时间戳以便逐字节复现：

```bash
python tools/generate_data.py --generated-at "2026-11-29 18:17"
```

脚本会交叉校验每棵树的根数、边数、深度、无文字节点数与 `diagram` 表是否一致；不一致即终止，不写出半成品。

## 数据流

```mermaid
flowchart LR
  A["*.xlsx<br/>diagram / node / relation / layout"] --> B["tools/generate_data.py"]
  B --> C["data/*.js<br/>n + i"]
  B --> D["data/manifest.js<br/>version + schema + stats"]
  C --> E["trees.html"]
  D --> E
```

## 数据契约

`manifest.js` 声明 `version: 2` 与 `schema.nodeFields`。前端只接受 v2，并按字段下标读取 `n` 行：

| 下标 | 字段 | 含义 |
|---:|---|---|
| 0 | `id` | 节点 ID（字符串） |
| 1 | `name` | 名称 |
| 2 | `other` | 附注 |
| 3 | `parentIndex` | 父节点在 `n` 中的下标；`-1` 表示根 |
| 4–7 | `x` / `y` / `w` / `h` | 坐标与尺寸，取整后写入 |
| 8 | `fill` | 可选，8 位 hex 颜色 |

行长为 8 或 9。父关系只取 `relation` 表中以「父子」开头的行；坐标取自 `layout` 表；取整沿用历史口径 `round()`（银行家舍入），不要改成 `floor(v + 0.5)`。版本或字段契约不匹配时，页面显式报错，不会静默错乱。

## 核对表

「核对表」视图会在浏览器端逐份重新载入数据并独立统计节点数、边数、根数、环数、深度与无文字节点数，再与 `manifest.stats` 逐项对比。出现差异时列出差异明细，而非只展示清单里的结论。

`推断端点` 与 `未连线` 两列来自生成器的 `diagram` 表与 `relation.needs_review` 标记；浏览器端无法从节点行还原，因此不参与独立重算，界面中已明确标注。
