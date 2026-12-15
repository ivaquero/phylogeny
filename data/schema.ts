/// <reference path="../src/globals.d.ts" />

/**
 * 数据契约真源（手写）：版本、字段名与顺序、必需/可选列、Excel 表头映射。
 *
 * 编译产物 schema.js 由 trees.html 以 <script src> 加载，挂到 window.TREE_SCHEMA；
 * tools/generate_data.ts 则从同一份产物里解析 JSON，两侧共用这一份定义。
 * 本文件必须保持为经典脚本（不含运行时 import/export），否则浏览器无法直接加载。
 */

const TREE_SCHEMA: TreeSchema = {
  "version": 2,
  "nodeFields": ["id", "name", "other", "parentIndex", "x", "y", "w", "h", "fill"],
  "requiredFields": ["id", "name", "other", "parentIndex", "x", "y", "w", "h"],
  "optionalFields": ["fill"],
  "sources": {
    "node": { "id": "node_id", "name": "name", "other": "other_text", "fill": "fill" },
    "layout": { "id": "node_id", "x": "x", "y": "y", "w": "w", "h": "h" },
    "relation": {
      "source": "source_id", "target": "target_id", "sourceName": "source_name",
      "targetName": "target_name", "type": "type", "review": "needs_review", "reason": "review_reason"
    },
    "diagram": {
      "nodes": "nodes", "edges": "tree_edges", "roots": "roots", "cycles": "cycles",
      "textless": "textless_nodes", "inferred": "inferred_endpoints",
      "unlinked": "unlinked_lines", "depth": "max_depth", "ok": "tree_ok"
    }
  }
};

(globalThis as typeof globalThis & { TREE_SCHEMA: TreeSchema }).TREE_SCHEMA = TREE_SCHEMA;
