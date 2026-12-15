/** 经典脚本共享的全局类型声明（不产生任何运行时代码）。 */

interface TreeSchema {
  version: number;
  nodeFields: string[];
  requiredFields: string[];
  optionalFields: string[];
  sources: Record<string, Record<string, string>>;
}

interface Stats {
  [name: string]: number;
}

interface Inferred {
  s: string;
  t: string;
  sn: string;
  tn: string;
  why: string;
}

/** 清单里的条目：只有 manifest.js 实际提供的字段。 */
interface TreeEntryBase {
  key: string;
  label: string;
  file: string;
  data: string;
  root: string;
  rootName: string;
  stats: Stats;
  inferredList: Inferred[];
}

/** 运行时条目：在清单字段之上补齐懒加载与结构诊断字段。 */
interface TreeEntry extends TreeEntryBase {
  _ready: boolean;
  _loading: boolean;
  _cbs: Array<(err: string | null) => void>;
  _loadError?: string | null;
  nodes: TreeNode[];
  _map: Map<string, TreeNode>;
  _roots: TreeNode[];
  _structure?: { roots: number; cycles: number; unreachable: number; broken: number };
  _verify?: VerifyResult | null;
}

interface Manifest {
  generatedAt: string;
  version: number;
  schema: TreeSchema;
  trees: TreeEntryBase[];
}

interface TreeNode {
  id: string;
  name: string;
  other: string;
  x: number;
  y: number;
  w: number;
  h: number;
  fill: string;
  review: number;
  reason: string;
  depth: number;
  children: number;
  _kids: TreeNode[];
  _parent: TreeNode | null;
  _label: string | null;
  _labelW: number;
  _badge: { x: number; y: number; w: number; h: number } | null;
  _cycle: boolean;
  _broken: boolean;
  _pd?: number;
  /** 布局阶段赋值；创建节点时初始化为 0，未布局前不参与绘制。 */
  _px: number;
  _py: number;
}

interface VerifyResult {
  ok: boolean;
  diffs: string[];
  nodes: number;
  edges: number;
  roots: number;
  cycles: number;
  depth: number;
  textless: number;
}

interface Window {
  TREE_SCHEMA?: TreeSchema;
  TREE_MANIFEST?: Manifest;
  OD_TREE_DATA: Record<string, { n: Array<Array<string | number>>; i: Inferred[] }>;
  /** 浏览器端启动成功；trees.html 的兜底脚本据此判断是否需要显示失败面板。 */
  PHY_BOOTED?: boolean;
  /** 浏览器端已自行给出失败原因（缺数据、契约不兼容等）；非空时不再显示兜底文案。 */
  PHY_ERROR?: string;
}
