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

interface TreeEntry {
  key: string;
  label: string;
  file: string;
  data: string;
  root: string;
  rootName: string;
  stats: Stats;
  inferredList: Inferred[];
  _ready?: boolean;
  _loading?: boolean;
  _cbs?: Array<(err: string | null) => void>;
  _loadError?: string | null;
  nodes?: TreeNode[];
  _map?: Map<string, TreeNode>;
  _roots?: TreeNode[];
  _structure?: { roots: number; cycles: number; unreachable: number; broken: number };
  _verify?: VerifyResult | null;
}

interface Manifest {
  generatedAt: string;
  version: number;
  schema: TreeSchema;
  trees: TreeEntry[];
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
  _px?: number;
  _py?: number;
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
  TREE_SCHEMA: TreeSchema;
  TREE_MANIFEST: Manifest;
  OD_TREE_DATA: Record<string, { n: Array<Array<string | number>>; i: Inferred[] }>;
}
