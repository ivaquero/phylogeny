/// <reference path="./globals.d.ts" />

/**
 * trees.html 的浏览器端逻辑（从内联脚本抽取并加类型）。
 * 编译产物 app.js 由 trees.html 以经典 <script src> 加载，不使用 import/export。
 * 契约、清单与树数据仍通过 window 上的三个全局对象交换。
 *
 * 纯逻辑（环计数、颜色校验）来自 src/core.ts，由 trees.html 先于本文件加载，
 * 生成器也使用同一份实现——不要再在这里或 tools/ 里复制算法。
 */

interface Layout {
  vis: TreeNode[];
  links: Array<[TreeNode, TreeNode]>;
  bounds: { minX: number; maxX: number; minY: number; maxY: number };
}

interface ThemeTokens {
  depth: string[];
  accent: string; ink: string; font: string; link: string;
  empty: string; emptyText: string; match: string;
  labelBg: string; badgeBg: string; badgeText: string;
}

interface AppState {
  idx: number;
  collapsed: Set<string>;
  selected: TreeNode | null;
  hover: TreeNode | null;
  query: string;
  matches: string[];
  coord: boolean;
  view: { x: number; y: number; k: number };
  dragging: boolean;
  moved: boolean;
  startX: number; startY: number; startVX: number; startVY: number;
  layout: Layout | null;
}

(function () {
      "use strict";

      /** 按 id 取元素并声明具体元素类型；页面结构缺元素时立即报错而不是静默空引用。 */
      function byId<T extends HTMLElement = HTMLElement>(id: string): T {
        const e = document.getElementById(id);
        if (!e) throw new Error("缺少页面元素 #" + id);
        return e as T;
      }

      const MANIFEST = window.TREE_MANIFEST || null;
      const hasData = !!(MANIFEST && MANIFEST.trees && MANIFEST.trees.length);
      const DATA: { generatedAt: string; trees: TreeEntry[] } = {
        generatedAt: MANIFEST && MANIFEST.generatedAt ? MANIFEST.generatedAt : "",
        trees: []
      };
      if (hasData) {
        DATA.trees = MANIFEST!.trees.map(function (m) {
          const t = Object.assign({} as TreeEntry, m);
          t._ready = false;
          t._loading = false;
          t._cbs = [];
          t.nodes = [];
          t._map = new Map();
          t._roots = [];
          return t;
        });
      }

      const els = {
        genAt: byId("genAt"),
        statusText: byId("statusText"),
        fileCount: byId("fileCount"),
        fileList: byId("fileList"),
        q: byId<HTMLInputElement>("q"),
        searchMeta: byId("searchMeta"),
        results: byId("results"),
        treeName: byId("treeName"),
        treeMeta: byId("treeMeta"),
        canvas: byId<HTMLCanvasElement>("treeCanvas"),
        wrap: byId("canvasWrap"),
        empty: byId("emptyState"),
        emptyText: byId("emptyText"),
        loadState: byId("loadState"),
        zoom: byId("zoomVal"),
        treeView: byId("treeView"),
        checkView: byId("checkView"),
        cards: byId("cards"),
        checkBody: byId("checkBody"),
        notes: byId("notes"),
        insp: byId("inspector"),
        inspBody: byId("inspBody"),
        inspClose: byId<HTMLButtonElement>("inspClose"),
        scrim: byId("scrim"),
        btnExpand: byId<HTMLButtonElement>("btnExpand"),
        btnAll: byId<HTMLButtonElement>("btnAll"),
        btnCollapse: byId<HTMLButtonElement>("btnCollapse"),
        btnCoord: byId<HTMLButtonElement>("btnCoord"),
        btnFit: byId<HTMLButtonElement>("btnFit")
      };

      function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
        const c = canvas.getContext("2d");
        if (!c) throw new Error("无法获取 Canvas 2D 上下文");
        return c;
      }
      const ctx = context2d(els.canvas);
      const state: AppState = {
        idx: 0,
        collapsed: new Set<string>(),
        selected: null,
        hover: null,
        query: "",
        matches: [],
        coord: false,
        view: { x: 0, y: 0, k: 1 },
        dragging: false,
        moved: false,
        // 拖拽起点与拖拽开始时的视口位置
        startX: 0, startY: 0, startVX: 0, startVY: 0,
        layout: null
      };
      const NARROW = function () { return window.matchMedia("(max-width:1180px)").matches; };

      if (!hasData) {
        els.genAt.textContent = "未载入数据";
        els.statusText.textContent = "缺少数据文件";
        els.empty.hidden = false;
        els.emptyText.textContent = "没有找到 window.TREE_MANIFEST。请把 trees.html 和 data/manifest.js 放在同一目录；若 data/ 为空，先在仓库根目录运行 pnpm gen（重新生成数据），若仓库刚克隆下来则先运行 pnpm install && pnpm build（见 README.md）。";
        window.PHY_ERROR = "缺少 data/manifest.js";
        return;
      }
      els.empty.hidden = true;

      // 数据契约：唯一真源是 data/schema.js（手写），manifest.js 里的副本必须与之一致。
      // parentIndex 是父节点在 n 数组中的下标，-1 表示根；optionalFields 里的列可缺省，
      // 且必须位于字段表末尾，缺省时按尾部省略处理。
      const RAW_SCHEMA = window.TREE_SCHEMA || null;
      if (!RAW_SCHEMA) {
        // schema.js 是编译产物，缺失时不能退回 manifest 副本静默继续：
        // 那样「唯一真源」与一致性校验都会被绕过，且没有任何告警。
        els.genAt.textContent = "缺少数据契约";
        els.statusText.textContent = "契约未加载";
        els.empty.hidden = false;
        els.emptyText.textContent = "没有找到 window.TREE_SCHEMA。data/schema.js 是数据契约的唯一真源，请先在仓库根目录运行 pnpm build 生成（见 README.md）。";
        window.PHY_ERROR = "缺少 data/schema.js";
        return;
      }
      const SCHEMA = RAW_SCHEMA;
      const NODE_FIELDS = SCHEMA.nodeFields || [];
      const OPTIONAL_FIELDS = SCHEMA.optionalFields || [];
      // 渲染所需的必需字段由契约声明；契约未声明时退化为“非可选字段”。
      const REQUIRED_FIELDS = SCHEMA.requiredFields ||
        NODE_FIELDS.filter(function (k) { return OPTIONAL_FIELDS.indexOf(k) < 0; });
      const REQUIRED_NODE_FIELDS = REQUIRED_FIELDS.length;
      const SUPPORTED_VERSION = SCHEMA.version || (MANIFEST && MANIFEST.version);
      const F: Record<string, number> = {};
      NODE_FIELDS.forEach(function (key, i) { F[key] = i; });

      function sameFields(a: string[] | undefined, b: string[] | undefined): boolean {
        return (a || []).join("|") === (b || []).join("|");
      }

      function contractError(manifest: Manifest): string | null {
        if (manifest.version !== SUPPORTED_VERSION) {
          return "manifest 版本 " + manifest.version + " 不受支持（契约为 v" + SUPPORTED_VERSION + "）";
        }
        const copy = manifest.schema;
        if (!copy ||
            !sameFields(copy.nodeFields, SCHEMA.nodeFields) ||
            !sameFields(copy.requiredFields, REQUIRED_FIELDS) ||
            !sameFields(copy.optionalFields, OPTIONAL_FIELDS)) {
          return "data/schema.js 与 data/manifest.js 的字段契约不一致";
        }
        const missing = REQUIRED_FIELDS.filter(function (k) {
          return NODE_FIELDS.indexOf(k) < 0;
        });
        if (missing.length) return "字段契约缺少必需列：" + missing.join(", ");
        const misordered = OPTIONAL_FIELDS.filter(function (k, i) {
          return NODE_FIELDS.indexOf(k) !== NODE_FIELDS.length - OPTIONAL_FIELDS.length + i;
        });
        if (misordered.length) return "可选字段必须位于字段表末尾：" + misordered.join(", ");
        return null;
      }

      const contractErr = contractError(MANIFEST!);
      if (contractErr) {
        els.genAt.textContent = "数据契约不匹配";
        els.statusText.textContent = "版本不兼容";
        els.empty.hidden = false;
        els.emptyText.textContent = contractErr + "。请重新生成 data/ 目录下的数据文件。";
        window.PHY_ERROR = contractErr;
        return;
      }

      // 主题变量只在 theme.css 里定义一份：CSS 用 var() 引用，Canvas 用这里读取。
      // theme.css 缺失时变量全为空，Canvas 会保留上一次的非法颜色，故内置一份兜底值。
      // 兜底刻意用中性灰阶，不复制 theme.css 的设计色：复制会造出「改了主题、
      // 兜底悄悄漂移」的第二真源；灰阶则明确表达「这是降级态，不是设计稿」，
      // 页面同时给出告警，二者不冲突。
      const THEME_FALLBACK = {
        depth: ["#3d4a46", "#576360", "#717d7a", "#8b9794", "#a5b0ad"],
        accent: "#3d4a46",
        ink: "#222b28",
        font: '"Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
        link: "rgba(34,43,40,.24)",
        empty: "rgba(85,95,92,.75)",
        emptyText: "rgba(85,95,92,.9)",
        match: "#8a6a2a",
        labelBg: "rgba(232,235,234,.92)",
        badgeBg: "rgba(34,43,40,.08)",
        badgeText: "#3d4a46"
      };
      function readTheme(): ThemeTokens {
        const cs = getComputedStyle(document.documentElement);
        const v = function (name: string): string { return cs.getPropertyValue(name).trim(); };
        const pick = function (name: string, fallback: string): string { return v(name) || fallback; };
        return {
          depth: ["--depth-1", "--depth-2", "--depth-3", "--depth-4", "--depth-5"]
            .map(function (n, i) { return pick(n, THEME_FALLBACK.depth[i]); }),
          accent: pick("--accent", THEME_FALLBACK.accent),
          ink: pick("--ink", THEME_FALLBACK.ink),
          font: pick("--font-canvas", THEME_FALLBACK.font),
          link: pick("--canvas-link", THEME_FALLBACK.link),
          empty: pick("--canvas-empty", THEME_FALLBACK.empty),
          emptyText: pick("--canvas-empty-text", THEME_FALLBACK.emptyText),
          match: pick("--canvas-match", THEME_FALLBACK.match),
          labelBg: pick("--canvas-label-bg", THEME_FALLBACK.labelBg),
          badgeBg: pick("--canvas-badge-bg", THEME_FALLBACK.badgeBg),
          badgeText: pick("--canvas-badge-text", THEME_FALLBACK.badgeText)
        };
      }
      const THEME = readTheme();
      const DEPTH_COLORS = THEME.depth;
      // 主题文件缺失会让整页失去配色，属于配置问题，需要明确告知而不是静默降级。
      const THEME_MISSING = !getComputedStyle(document.documentElement)
        .getPropertyValue("--accent").trim();

      // 节点尺寸缺省值：坐标模式的命中区与连线端点共用同一组常量。
      const NODE_W = 40;
      const NODE_H = 16;
      // 视图适配的留白与缩放上下限。
      const FIT_PAD = 56;
      const FIT_LABEL_ROOM = 190;
      const FIT_VERTICAL_ROOM = 40;
      const FIT_OFFSET_X = 14;
      const FIT_OFFSET_Y = 20;
      const ZOOM_MIN = 0.02;
      const ZOOM_MAX = 6;
      const ZOOM_MAX_FIT = 1.35;

      // 画布字体。测量与绘制必须用同一个字号，否则标签截断宽度算错。
      const FONT_LABEL = "12px ", FONT_LABEL_BOLD = "600 12px ",
            FONT_LABEL_ITALIC = "italic 11.5px ", FONT_BADGE = "10.5px ";

      // 绘制几何。draw() 负责画、pick() 负责命中，两边共用同一组数值：
      // 命中区从绘制偏移推导，改绘制时命中区自动跟随，
      // 不会出现「画得出却点不中」的静默错位。
      const G = {
        labelDx: 12,        // 文字起点（节点右侧）
        labelGap: 7,        // 标签底衬左缘（节点右侧）
        labelPadW: 12,      // 底衬在文字宽度之外的留白
        labelPadH: 20,      // 底衬高度
        labelRadius: 3,     // 底衬圆角
        labelMaxW: 168,     // 标签最大像素宽，超出截断加省略号
        hitLeft: 10,        // 命中区左侧外扩
        hitRight: 2,        // 命中区右缘相对文字末端的额外外扩
        hitHalfH: 12,       // 命中区半高
        hitCoordPad: 4,     // 坐标模式下命中区四边外扩
        hitEmptyW: 46,      // 无文字节点的命中宽度
        hitLabelW: 60,      // 标签宽度未知时的兜底命中宽度
        hitBadgePad: 3,     // 徽章命中区外扩
        linkGap: 7,         // 连线端点与节点的距离
        linkCurve: 34,      // 连线贝塞尔控制点外伸
        badgeGap: 18,       // 徽章与标签末端的距离
        badgePadX: 2,       // 徽章底衬左缘相对徽章起点
        badgePadY: 8,       // 徽章底衬上移
        badgeBoxH: 16,      // 徽章底衬高度
        badgeBoxPad: 10,    // 徽章底衬在文字宽度之外的留白
        badgeTextDx: 3,     // 徽章文字起点
        badgeRadius: 3,     // 徽章底衬圆角
        badgeHitDy: 9,      // 徽章命中区上移
        badgeHitH: 18       // 徽章命中区高度
      };

      // 节点半径与描边宽度：除以缩放系数，保证屏幕上粗细恒定。
      const R_NODE = 3.2, R_NODE_MIN = 2.4, R_NODE_SEL = 3.6, R_NODE_SEL_MIN = 5.2,
            R_EMPTY = 3.4, STROKE_LINK = 1, STROKE_EMPTY = 1.1,
            STROKE_MATCH = 1.6, STROKE_SEL = 1.4,
            RING_MATCH = 4.2, RING_SEL = 5.2;

      // 环计数：沿父链回溯，环上节点归入同一个环，每个环只计一次。
      // prep（判定能否绘制）与核对表（独立重算）共用这一实现：
      // 两者都只依据节点行推导，不读清单里的统计字段。
      function prep(tree: TreeEntry): string | null {
        const store = window.OD_TREE_DATA || {};
        const raw = store[tree.key];
        if (!raw || !raw.n || !raw.n.length) return "数据文件里没有该树的内容";
        const rows = raw.n;
        for (let i = 0; i < rows.length; i++) {
          if (rows[i].length < REQUIRED_NODE_FIELDS || rows[i].length > NODE_FIELDS.length) {
            return "第 " + (i + 1) + " 行有 " + rows[i].length + " 个字段，期望 " +
              REQUIRED_NODE_FIELDS + "–" + NODE_FIELDS.length;
          }
        }
        let nodes: TreeNode[] = rows.map(function (r) {
          const name = String(r[F.name] || "");
          return {
            id: String(r[F.id]),
            name: name,
            other: String(r[F.other] || ""),
            x: Number(r[F.x] || 0), y: Number(r[F.y] || 0),
            w: Number(r[F.w] || 0), h: Number(r[F.h] || 0),
            fill: PhyCore.isHexColor(r[F.fill]) ? String(r[F.fill]) : "",
            review: name ? 0 : 1,
            reason: name ? "" : "源图为空白主题，没有文字",
            depth: -1, children: 0,
            _kids: [], _parent: null, _label: null, _labelW: 0, _badge: null,
            _px: 0, _py: 0
          };
        });
        const map = new Map<string, TreeNode>();
        nodes.forEach(function (n) { map.set(n.id, n); });
        nodes.forEach(function (n, i) {
          const pi = rows[i][F.parentIndex];
          if (pi === -1) return;                       // 契约里 -1 即根
          // 父下标越界或类型非法时不挂父节点：该行自然成为根，由下方根数检查报错。
          if (typeof pi === "number" && pi >= 0 && pi < nodes.length) {
            n._parent = nodes[pi];
            n._parent._kids.push(n);
          }
        });
        nodes.forEach(function (n) {
          n._kids.sort(function (a, b) { return (a.y - b.y) || a.name.localeCompare(b.name); });
        });
        const roots = nodes.filter(function (n) { return !n._parent; });
        const cycles = PhyCore.countCycles(nodes, function (n) { return n._parent; }).count;
        // 迭代遍历：不用递归，成环或断链都不会栈溢出
        const stack: Array<[TreeNode, number]> = roots.map(function (r) { return [r, 0]; });
        while (stack.length) {
          const top = stack.pop()!;
          const node = top[0];
          const level = top[1];
          if (node.depth >= 0) continue;
          node.depth = level;
          node.children = node._kids.length;
          for (let k = node._kids.length - 1; k >= 0; k--) stack.push([node._kids[k], level + 1]);
        }
        const unreachable = nodes.filter(function (n) { return n.depth < 0; });
        // 结构诊断先落库：即便结构有问题，核对表也要能独立重算并指出差异，
        // 而不是只报一句「无法重算」。
        tree.nodes = nodes;
        tree._map = map;
        tree._roots = roots;
        if (!roots.length) return "没有根节点：父子关系可能成环";
        if (roots.length > 1) return "存在 " + roots.length + " 个根节点：父子关系可能断链";
        if (cycles) return "父子关系存在 " + cycles + " 个环";
        if (unreachable.length) return unreachable.length + " 个节点无法从根节点到达（父子关系断链）";
        tree._ready = true;
        return null;
      }

      function current(): TreeEntry { return DATA.trees[state.idx]; }

      function baseCollapsed(tree: TreeEntry): Set<string> {
        let s = new Set<string>();
        tree.nodes.forEach(function (n) {
          if (n.children > 0 && n.depth >= 2) s.add(n.id);
        });
        return s;
      }

      function fam(): TreeEntry | null {
        let t = current();
        return (t && t._ready) ? t : null;
      }

      function ensureTree(i: number, cb: (err: string | null) => void): void {
        let t = DATA.trees[i];
        if (!t) { cb("索引超出范围"); return; }
        if (t._ready) { cb(null); return; }
        if (t._loading) { t._cbs.push(cb); return; }
        t._loading = true;
        t._cbs = [cb];
        const script = document.createElement("script");
        script.async = true;
        script.src = t.data;
        script.onload = function () {
          t._loading = false;
          const err = prep(t);
          let cbs = t._cbs;
          t._cbs = [];
          cbs.forEach(function (f) { f(err); });
        };
        script.onerror = function () {
          t._loading = false;
          const cbs = t._cbs;
          t._cbs = [];
          cbs.forEach(function (f) { f("找不到 " + t.data); });
        };
        document.head.appendChild(script);
      }

      function setLoading(on: boolean): void {
        els.loadState.hidden = !on;
        // 主题缺失时 empty 面板承载提示文案，不能被加载态覆盖掉。
        if (on && !THEME_MISSING) { els.empty.hidden = true; }
      }

      function layoutTidy(tree: TreeEntry): Layout {
        const rowH = 26;
        const colW = 208;
        let cursor = 0;
        const vis: TreeNode[] = [];
        const pos = new Map<string, { x: number; y: number }>();

        // 迭代后序遍历：与递归实现同序（子节点先于父节点、同层按孩子顺序），
        // 但不占调用栈，深树不会爆栈——与 prep 同一口径。
        tree._roots.forEach(function (root) {
          const stack = [{ node: root, depth: 0, expanded: false }];
          while (stack.length) {
            const top = stack[stack.length - 1];
            if (!top.expanded) {
              top.expanded = true;
              const kids = state.collapsed.has(top.node.id) ? [] : top.node._kids;
              for (let k = kids.length - 1; k >= 0; k--) {
                stack.push({ node: kids[k], depth: top.depth + 1, expanded: false });
              }
              continue;
            }
            stack.pop();
            const n = top.node;
            const kids = state.collapsed.has(n.id) ? [] : n._kids;
            let y;
            if (kids.length === 0) {
              y = cursor;
              cursor += rowH;
            } else {
              // 孩子的 y 已在后序里算好，父节点取首尾中点。
              const first = pos.get(kids[0].id)!.y;
              const last = pos.get(kids[kids.length - 1].id)!.y;
              y = (first + last) / 2;
            }
            n._pd = top.depth;
            pos.set(n.id, { x: top.depth * colW, y: y });
            vis.push(n);
          }
        });

        let links: Array<[TreeNode, TreeNode]> = [];
        vis.forEach(function (n) {
          if (state.collapsed.has(n.id)) return;
          n._kids.forEach(function (k: TreeNode) {
            if (pos.has(k.id)) links.push([n, k]);
          });
        });

        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        vis.forEach(function (n) {
          const p = pos.get(n.id)!;
          n._px = p.x;
          n._py = p.y;
          minX = Math.min(minX, p.x);
          maxX = Math.max(maxX, p.x);
          minY = Math.min(minY, p.y);
          maxY = Math.max(maxY, p.y);
        });
        return { vis: vis, links: links, bounds: { minX: minX, maxX: maxX, minY: minY, maxY: maxY } };
      }

      function layoutCoords(tree: TreeEntry): Layout {
        const vis = tree.nodes;
        let links: Array<[TreeNode, TreeNode]> = [];
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        vis.forEach(function (n) {
          n._px = n.x;
          n._py = n.y;
          n._pd = n.depth || 0;
          minX = Math.min(minX, n.x);
          maxX = Math.max(maxX, n.x + (n.w || NODE_W));
          minY = Math.min(minY, n.y);
          maxY = Math.max(maxY, n.y + (n.h || NODE_H));
        });
        tree.nodes.forEach(function (n) {
          if (n._parent) links.push([n._parent, n]);
        });
        return { vis: vis, links: links, bounds: { minX: minX, maxX: maxX, minY: minY, maxY: maxY } };
      }

      function layout(): Layout | null {
        // 数据文件还在懒加载时没有可布局的树：保持空布局，不抛错，等载入完成后重排。
        const tree = fam();
        if (!tree) return null;
        state.layout = state.coord ? layoutCoords(tree) : layoutTidy(tree);
        measureLabels(state.layout.vis);
        return state.layout;
      }

      function measureLabels(vis: TreeNode[]): void {
        ctx.save();
        ctx.font = FONT_LABEL + THEME.font;
        vis.forEach(function (n) {
          const text = n.name || "";
          if (!text) { n._label = ""; n._labelW = 0; return; }
          if (ctx.measureText(text).width <= G.labelMaxW) {
            n._label = text;
          } else {
            let cut = text;
            while (cut.length > 1 && ctx.measureText(cut + "…").width > G.labelMaxW) {
              cut = cut.slice(0, -1);
            }
            n._label = cut + "…";
          }
          n._labelW = ctx.measureText(n._label).width;
        });
        ctx.restore();
      }

      function canvasSize(): { w: number; h: number } {
        let r = els.canvas.getBoundingClientRect();
        return { w: Math.max(1, r.width), h: Math.max(1, r.height) };
      }

      function fitView(): void {
        let l = state.layout;
        if (!l || !l.vis.length) return;
        let size = canvasSize();
        let b = l.bounds;
        const bw = Math.max(1, b.maxX - b.minX + FIT_LABEL_ROOM);
        const bh = Math.max(1, b.maxY - b.minY + FIT_VERTICAL_ROOM);
        let k = Math.min((size.w - FIT_PAD * 2) / bw, (size.h - FIT_PAD * 2) / bh);
        k = Math.max(ZOOM_MIN, Math.min(k, ZOOM_MAX_FIT));
        state.view.k = k;
        state.view.x = (size.w - bw * k) / 2 - b.minX * k + FIT_OFFSET_X * k;
        state.view.y = (size.h - bh * k) / 2 - b.minY * k + FIT_OFFSET_Y * k;
        els.zoom.textContent = Math.round(k * 100) + "%";
        draw();
      }

      function centerNode(n: TreeNode): void {
        if (!n) return;
        let size = canvasSize();
        state.view.x = size.w / 2 - n._px * state.view.k;
        state.view.y = size.h / 2 - n._py * state.view.k;
        draw();
      }

      function resizeCanvas(): void {
        let size = canvasSize();
        let dpr = window.devicePixelRatio || 1;
        els.canvas.width = Math.round(size.w * dpr);
        els.canvas.height = Math.round(size.h * dpr);
        scheduleDraw();
      }

      // 高频交互（拖动、缩放、悬停）合并到一帧绘制，避免重复重绘。
      let drawQueued = false;
      function scheduleDraw(): void {
        if (drawQueued) return;
        drawQueued = true;
        requestAnimationFrame(function () {
          drawQueued = false;
          draw();
        });
      }

      function draw(): void {
        const size = canvasSize();
        const dpr = window.devicePixelRatio || 1;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, size.w, size.h);
        if (!state.layout) return;

        let v = state.view;
        ctx.setTransform(dpr * v.k, 0, 0, dpr * v.k, dpr * v.x, dpr * v.y);
        let l = state.layout;
        const labelVisible = v.k > 0.45;
        const selected = state.selected;
        const hover = state.hover;
        const matchSet = new Set<string>(state.matches);

        // links
        ctx.strokeStyle = THEME.link;
        ctx.lineWidth = STROKE_LINK / v.k;
        ctx.lineCap = "round";
        ctx.beginPath();
        l.links.forEach(function (pair) {
          const a = pair[0];
          let b = pair[1];
          if (state.coord) {
            const ax = a._px + (a.w || NODE_W) / 2;
            const ay = a._py + (a.h || NODE_H) / 2;
            let bx = b._px + (b.w || NODE_W) / 2;
            let by = b._py + (b.h || NODE_H) / 2;
            ctx.moveTo(ax, ay);
            ctx.lineTo(bx, by);
          } else {
            const x1 = a._px + G.linkGap;
            const y1 = a._py;
            const x2 = b._px - G.linkGap;
            const y2 = b._py;
            ctx.moveTo(x1, y1);
            ctx.bezierCurveTo(x1 + G.linkCurve, y1, x2 - G.linkCurve, y2, x2, y2);
          }
        });
        ctx.stroke();

        // nodes
        l.vis.forEach(function (n) {
          const col = DEPTH_COLORS[Math.min(n._pd || 0, DEPTH_COLORS.length - 1)] || DEPTH_COLORS[2];
          const isSel = selected && selected.id === n.id;
          const isHover = hover && hover.id === n.id;
          const isMatch = matchSet.has(n.id);
          const r = isSel
            ? Math.max(R_NODE_SEL_MIN, R_NODE_SEL / v.k)
            : Math.max(R_NODE, R_NODE_MIN / v.k);

          if (!n.name) {
            ctx.beginPath();
            ctx.arc(n._px, n._py, Math.max(R_EMPTY, R_NODE_MIN / v.k), 0, Math.PI * 2);
            ctx.strokeStyle = THEME.empty;
            ctx.lineWidth = STROKE_EMPTY / v.k;
            ctx.stroke();
          } else {
            ctx.beginPath();
            ctx.arc(n._px, n._py, r, 0, Math.PI * 2);
            ctx.fillStyle = col;
            ctx.fill();
          }

          if (isMatch) {
            ctx.beginPath();
            ctx.arc(n._px, n._py, r + RING_MATCH / v.k, 0, Math.PI * 2);
            ctx.strokeStyle = THEME.match;
            ctx.lineWidth = STROKE_MATCH / v.k;
            ctx.stroke();
          }
          if (isSel) {
            ctx.beginPath();
            ctx.arc(n._px, n._py, r + RING_SEL / v.k, 0, Math.PI * 2);
            ctx.strokeStyle = col;
            ctx.lineWidth = STROKE_SEL / v.k;
            ctx.stroke();
          }

          let showLabel = !!n._label && (labelVisible || isSel || isHover || isMatch);
          if (!n._label && (isSel || isHover)) showLabel = true;
          if (showLabel) {
            const labelText = n._label || "未命名";
            ctx.font = (isSel ? FONT_LABEL_BOLD : FONT_LABEL) + THEME.font;
            ctx.textBaseline = "middle";
            const lw = n._labelW || ctx.measureText(labelText).width;
            if (isHover || isSel) {
              ctx.fillStyle = THEME.labelBg;
              roundRect(n._px + G.labelGap, n._py - G.labelPadH / 2,
                        lw + G.labelPadW, G.labelPadH, G.labelRadius);
              ctx.fill();
            }
            ctx.fillStyle = n.name ? (isSel ? THEME.accent : THEME.ink) : THEME.emptyText;
            if (!n.name) ctx.font = FONT_LABEL_ITALIC + THEME.font;
            ctx.fillText(labelText, n._px + G.labelDx, n._py + 0.5);
          }

          // expand badge
          n._badge = null;
          if (!state.coord && n._kids.length && state.collapsed.has(n.id)) {
            const bx = n._px + (n._label ? n._labelW : (n.name ? 0 : 4)) + G.badgeGap;
            const by = n._py;
            const txt = "+" + n._kids.length;
            ctx.font = FONT_BADGE + THEME.font;
            const tw = ctx.measureText(txt).width;
            const boxW = tw + G.badgeBoxPad;
            if (labelVisible || isSel || isHover) {
              ctx.fillStyle = THEME.badgeBg;
              roundRect(bx - G.badgePadX, by - G.badgePadY, boxW, G.badgeBoxH, G.badgeRadius);
              ctx.fill();
              ctx.fillStyle = THEME.badgeText;
              ctx.textBaseline = "middle";
              ctx.fillText(txt, bx + G.badgeTextDx, by + 0.5);
            }
            n._badge = { x: bx - G.badgePadX, y: by - G.badgeHitDy, w: boxW, h: G.badgeHitH };
          }
        });
      }

      function roundRect(x: number, y: number, w: number, h: number, r: number): void {
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r);
        ctx.closePath();
      }

      function worldPoint(ev: { clientX: number; clientY: number }): { x: number; y: number; sx: number; sy: number } {
        const rect = els.canvas.getBoundingClientRect();
        const sx = ev.clientX - rect.left;
        const sy = ev.clientY - rect.top;
        return {
          x: (sx - state.view.x) / state.view.k,
          y: (sy - state.view.y) / state.view.k,
          sx: sx, sy: sy
        };
      }

      function pick(pt: { x: number; y: number }): { node: TreeNode; badge: boolean } | null {
        const l = state.layout;
        if (!l) return null;
        let best = null;
        let bestD = Infinity;
        for (let i = l.vis.length - 1; i >= 0; i--) {
          let n = l.vis[i];
          if (n._badge) {
            let b = n._badge;
            if (pt.x >= b.x - G.hitBadgePad && pt.x <= b.x + b.w + G.hitBadgePad &&
                pt.y >= b.y - G.hitBadgePad && pt.y <= b.y + b.h + G.hitBadgePad) {
              return { node: n, badge: true };
            }
          }
          let hit;
          if (state.coord) {
            hit = pt.x >= n._px - G.hitCoordPad &&
              pt.x <= n._px + (n.w || NODE_W) + G.hitCoordPad &&
              pt.y >= n._py - G.hitCoordPad &&
              pt.y <= n._py + (n.h || NODE_H) + G.hitCoordPad;
          } else {
            // 右缘由 labelDx 推导：改标签起点，命中区自动跟随。
            const w = n.name ? (n._labelW || G.hitLabelW) : G.hitEmptyW;
            hit = pt.x >= n._px - G.hitLeft &&
              pt.x <= n._px + G.labelDx + G.hitRight + w &&
              Math.abs(pt.y - n._py) <= G.hitHalfH;
          }
          if (hit) {
            const d = Math.abs(pt.x - n._px) + Math.abs(pt.y - n._py);
            if (d < bestD) { bestD = d; best = { node: n, badge: false }; }
          }
        }
        return best;
      }

      // 徽章点击与双击共用同一套折叠切换。
      function toggleCollapsed(id: string): void {
        if (state.collapsed.has(id)) state.collapsed.delete(id);
        else state.collapsed.add(id);
        layout();
        draw();
      }

      function selectNode(n: TreeNode | null): void {
        state.selected = n;
        renderInspector(n);
        if (n) centerNode(n);
        draw();
        if (NARROW() && n) openInspector(true);
      }

      function openInspector(on: boolean): void {
        els.insp.classList.toggle("open", !!on);
        els.scrim.classList.toggle("show", !!on);
      }

      function renderInspector(n: TreeNode | null): void {
        if (!n) {
          els.inspBody.innerHTML = '<p class="empty-note">在画布上点一个节点，这里会显示它在 Excel 里的名称、父节点、层级、坐标和核对标记。</p>';
          return;
        }
        const chain: TreeNode[] = [];
        let cur: TreeNode | null = n;
        let guard = 0;
        while (cur && guard++ < 200) {
          chain.unshift(cur);
          cur = cur._parent ?? null;
        }
        const pathHtml = chain.map(function (x, i) {
          const last = i === chain.length - 1;
          if (last) return '<span class="cur">' + esc(x.name || "未命名") + '</span>';
          return '<button type="button" data-goto="' + esc(x.id) + '">' + esc(x.name || "未命名") + '</button><span class="sep">/</span>';
        }).join("");

        const kids = n._kids || [];
        let kidHtml = kids.slice(0, 12).map(function (k) {
          return '<li><button type="button" data-goto="' + esc(k.id) + '">' + esc(k.name || "未命名" + " · #" + k.id) + '</button></li>';
        }).join("");
        if (kids.length > 12) kidHtml += '<li><span class="muted">另有 ' + (kids.length - 12) + ' 个</span></li>';

        const reviewChip = n.review
          ? '<span class="chip warn">待核对 · ' + esc(n.reason || "需要人工确认") + '</span>'
          : '<span class="chip ok">解析正常</span>';

        els.inspBody.innerHTML =
          '<div class="insp-name">' + esc(n.name || "未命名节点") + '</div>' +
          (n.other ? '<div class="insp-other">' + esc(n.other) + '</div>' : '') +
          '<div class="chips">' +
          '<span class="chip">第 ' + n.depth + ' 层</span>' +
          '<span class="chip">' + n.children + ' 个子节点</span>' +
          reviewChip +
          '</div>' +
          '<section class="sect"><h3>祖先路径</h3><div class="path">' + pathHtml + '</div></section>' +
          '<section class="sect"><h3>Excel 坐标</h3><dl class="kv">' +
          '<dt>x / y</dt><dd>' + fmt(n.x) + ' / ' + fmt(n.y) + '</dd>' +
          '<dt>宽 / 高</dt><dd>' + fmt(n.w) + ' / ' + fmt(n.h) + '</dd>' +
          '<dt>节点 ID</dt><dd class="mono">' + esc(n.id) + '</dd>' +
          '<dt>填充色</dt><dd>' + (n.fill ? '<i class="swatch" style="background:' + esc(n.fill) + '"></i>' + esc(n.fill) : "—") + '</dd>' +
          '</dl></section>' +
          '<section class="sect"><h3>子节点' + (kids.length ? ' · ' + kids.length : '') + '</h3>' +
          (kids.length ? '<ul class="childlist">' + kidHtml + '</ul>' : '<p class="muted" style="margin:0;font-size:12.5px">没有子节点。</p>') +
          '</section>';

        const btns = els.inspBody.querySelectorAll("[data-goto]");
        for (let i = 0; i < btns.length; i++) {
          btns[i].addEventListener("click", function (this: Element) {
            const id = this.getAttribute("data-goto");
            const t = fam();
            if (!t || !id) return;
            const target = t._map.get(id);
            if (!target) return;
            expandTo(target);
            layout();
            selectNode(target);
          });
        }
      }

      function esc(s: unknown): string {
        return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
          return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as Record<string, string>)[c];
        });
      }
      function fmt(v: unknown): string { return (Math.round((Number(v) || 0) * 100) / 100).toString(); }

      function expandTo(n: TreeNode): void {
        let cur = n._parent;
        let guard = 0;
        while (cur && guard++ < 300) {
          state.collapsed.delete(cur.id);
          cur = cur._parent;
        }
      }

      function renderFiles(): void {
        els.fileCount.textContent = DATA.trees.length + " 份";
        els.fileList.innerHTML = "";
        DATA.trees.forEach(function (t, i) {
          let li = document.createElement("li");
          let b = document.createElement("button");
          b.type = "button";
          b.setAttribute("aria-current", i === state.idx ? "true" : "false");
          const flag = t.stats.inferred > 0
            ? '<span class="flag">' + t.stats.inferred + ' 条推断端点</span>'
            : '<span class="ok">结构完整</span>';
          b.innerHTML = '<span class="fname">' + esc(t.label || t.key) + '</span>' +
            '<span class="fcount">' + t.stats.nodes + '</span>' +
            '<span class="fsub">' + t.stats.edges + ' 条关系 · 深度 ' + t.stats.depth + ' · ' + flag + '</span>';
          b.addEventListener("click", function () { switchFile(i); });
          li.appendChild(b);
          els.fileList.appendChild(li);
        });
      }

      function switchFile(i: number): void {
        state.idx = i;
        state.selected = null;
        state.hover = null;
        state.query = "";
        state.matches = [];
        state.coord = false;
        els.q.value = "";
        els.results.hidden = true;
        els.results.innerHTML = "";
        els.searchMeta.textContent = "";
        // 主题缺失时 empty 面板承载提示文案，切换文件不应把它藏掉。
        if (!THEME_MISSING) { els.empty.hidden = true; }
        els.btnCoord.setAttribute("aria-pressed", "false");
        state.layout = null;
        draw();
        renderFiles();
        updateHead();
        renderInspector(null);
        openInspector(false);
        setLoading(true);
        ensureTree(i, function (err) {
          if (state.idx !== i) return;
          setLoading(false);
          if (err) {
            els.empty.hidden = false;
            els.emptyText.textContent = "载入 " + DATA.trees[i].file + " 失败：" + err;
            return;
          }
          let t = DATA.trees[i];
          state.collapsed = baseCollapsed(t);
          layout();
          fitView();
        });
      }

      function updateHead(): void {
        let t = current();
        if (!t) return;
        els.treeName.textContent = t.label || t.key;
        els.treeMeta.innerHTML = '<b>' + t.stats.nodes + '</b> 节点 · <b>' + t.stats.edges +
          '</b> 条关系 · 深度 <b>' + t.stats.depth + '</b> · 根 <b>' + esc(t.rootName || "—") + '</b>';
      }

      function runSearch(): void {
        const q = state.query.trim().toLowerCase();
        let t = fam();
        if (!t) return;
        state.matches = [];
        els.results.innerHTML = "";
        if (!q) {
          els.results.hidden = true;
          els.searchMeta.textContent = "";
          draw();
          return;
        }
        const hits = t.nodes.filter(function (n) {
          return (n.name && n.name.toLowerCase().indexOf(q) >= 0) ||
            (n.other && n.other.toLowerCase().indexOf(q) >= 0);
        });
        state.matches = hits.map(function (n) { return n.id; });
        els.searchMeta.textContent = hits.length ? "找到 " + hits.length + " 个节点" : "没有匹配";
        if (hits.length) {
          els.results.hidden = false;
          hits.slice(0, 40).forEach(function (n) {
            let li = document.createElement("li");
            let b = document.createElement("button");
            b.type = "button";
            b.innerHTML = '<b>' + esc(n.name || "未命名") + '</b><span>第 ' + n.depth + ' 层 · ' + esc(shortPath(n)) + '</span>';
            b.addEventListener("click", function () {
              expandTo(n);
              layout();
              const fresh = fam()!._map.get(n.id);
              selectNode(fresh ?? null);
            });
            li.appendChild(b);
            els.results.appendChild(li);
          });
          if (hits.length > 40) {
            const li = document.createElement("li");
            li.innerHTML = '<span class="muted" style="font-size:11.5px;padding:6px 10px;display:block">仅列出前 40 个，画布上已标出全部匹配</span>';
            els.results.appendChild(li);
          }
        } else {
          els.results.hidden = true;
        }
        draw();
      }

      function shortPath(n: TreeNode): string {
        const parts: string[] = [];
        let cur = n._parent;
        let guard = 0;
        while (cur && guard++ < 4) {
          parts.unshift(cur.name || "未命名");
          cur = cur._parent;
        }
        return parts.join(" / ") || "根节点";
      }

      // 浏览器端独立重算：只从 data/ 的节点行出发，不消费清单里的统计字段。
      // inferred / unlinked 无法由节点行还原，仍标注为生成器元数据。
      let verifyDone = false;
      let verifyRunning = false;

      function verifyTree(t: TreeEntry): VerifyResult | null {
        // 结构有问题时 prep 仍会交出节点行，所以这里照样能重算并指出差异；
        // 只有行本身不合法（字段数越界）才无法重算。
        if (!t.nodes || !t.nodes.length) return null;
        const nodes = t.nodes;
        let edges = 0;
        let textless = 0;
        let depth = 0;
        nodes.forEach(function (n) {
          if (n._parent) edges++;
          if (!n.name) textless++;
          if (n.depth > depth) depth = n.depth;
        });
        const cycles = PhyCore.countCycles<TreeNode>(nodes, function (n) { return n._parent; }).count;
        let s = t.stats || {};
        const diffs: string[] = [];
        [["nodes", nodes.length, s.nodes], ["edges", edges, s.edges],
         ["roots", t._roots.length, s.roots], ["cycles", cycles, s.cycles],
         ["depth", depth, s.depth], ["textless", textless, s.textless]
        ].forEach(function (p) {
          if (p[1] !== p[2]) diffs.push(p[0] + "：清单 " + p[2] + " / 实测 " + p[1]);
        });
        return {
          ok: diffs.length === 0, diffs: diffs,
          nodes: nodes.length, edges: edges, roots: t._roots.length,
          cycles: cycles, depth: depth, textless: textless
        };
      }

      function ensureAllTrees(cb: () => void): void {
        let left = DATA.trees.length;
        if (!left) { cb(); return; }
        DATA.trees.forEach(function (t, i) {
          ensureTree(i, function (err) {
            // 载入失败的原因留着，核对表里要能说清是哪一份、为什么。
            t._loadError = err || null;
            if (--left === 0) cb();
          });
        });
      }

      function renderCheck(): void {
        if (!verifyDone) {
          if (!verifyRunning) {
            verifyRunning = true;
            ensureAllTrees(function () {
              verifyRunning = false;
              verifyDone = true;
              DATA.trees.forEach(function (t) { t._verify = verifyTree(t); });
              renderCheck();
            });
          }
          els.cards.innerHTML = '<div class="card"><b>…</b><span>正在重算</span></div>';
          els.checkBody.innerHTML = "";
          els.notes.innerHTML = '<div class="note"><h3>正在独立重算</h3><p>浏览器正在逐份读取 data/ 中的节点数据并重新统计结构，请稍候。</p></div>';
          return;
        }
        renderCheckReady();
      }

      function renderCheckReady(): void {
        const trees = DATA.trees;
        let totalNodes = 0;
        let totalEdges = 0;
        let verifiedCount = 0;
        let textless = 0;
        let inferred = 0;
        const failed: string[] = [];
        const mismatches: string[] = [];
        trees.forEach(function (t) {
          let v = t._verify;
          totalNodes += v ? v.nodes : (t.stats.nodes || 0);
          totalEdges += v ? v.edges : (t.stats.edges || 0);
          textless += v ? v.textless : (t.stats.textless || 0);
          inferred += t.stats.inferred || 0;
          if (v && v.ok) verifiedCount++;
          if (!v) failed.push(esc(t.label || t.key) + (t._loadError ? "（" + esc(t._loadError) + "）" : ""));
          if (v && !v.ok) mismatches.push(esc(t.label || t.key) + "：" + esc(v.diffs.join("；")));
        });

        els.cards.innerHTML =
          '<div class="card"><b>' + trees.length + '</b><span>份 Excel</span></div>' +
          '<div class="card"><b>' + totalNodes.toLocaleString("zh-CN") + '</b><span>实测节点行</span></div>' +
          '<div class="card"><b>' + totalEdges.toLocaleString("zh-CN") + '</b><span>实测父子关系</span></div>' +
          '<div class="card"><b>' + verifiedCount + '/' + trees.length + '</b><span>实测与清单一致</span></div>';

        els.checkBody.innerHTML = "";
        trees.forEach(function (t, i) {
          const v = t._verify;
          let s = t.stats;
          const tr = document.createElement("tr");
          const cells = v
            ? [v.nodes, v.edges, v.roots, v.cycles, v.depth, v.textless]
            : [s.nodes, s.edges, s.roots, s.cycles, s.depth, s.textless];
          const verdict = !v
            ? '<span class="verdict warn"><i></i>无法重算</span>'
            : v.diffs.length
              ? '<span class="verdict warn"><i></i>' + v.diffs.length + ' 项不符</span>'
              : (s.inferred ? '<span class="verdict warn"><i></i>实测通过 · ' + s.inferred + ' 条推断</span>'
                            : '<span class="verdict"><i></i>实测通过</span>');
          tr.innerHTML =
            '<td><button class="filelink" type="button" data-file="' + i + '">' + esc(t.label || t.key) + '</button></td>' +
            cells.map(function (c) { return '<td class="num">' + c + '</td>'; }).join("") +
            '<td class="num">' + s.inferred + '</td>' +
            '<td class="num">' + s.unlinked + '</td>' +
            '<td>' + verdict + '</td>';
          els.checkBody.appendChild(tr);
        });

        const issues = [];
        if (mismatches.length) {
          issues.push('<div class="note warn"><h3>' + mismatches.length + ' 份导图的实测统计与清单不符</h3><p>' + mismatches.join('<br>') + '</p></div>');
        } else if (failed.length) {
          issues.push('<div class="note warn"><h3>' + failed.length + ' 份导图无法重算</h3><p>' + failed.join("、") + '。这些行的数据文件载入失败或行格式不合法，表中仍显示清单值。</p></div>');
        } else {
          issues.push('<div class="note ok"><h3>浏览器端独立重算通过</h3><p>' + trees.length + ' 份导图的节点数、边数、根数、环数、深度与无文字节点数均与清单一致。重算只读取 data/ 的节点行，不依赖清单里的统计字段。</p></div>');
        }
        if (inferred) {
          const details: string[] = [];
          trees.forEach(function (t) {
            (t.inferredList || []).forEach(function (e) {
              details.push(esc(t.label || t.key) + ' · #' + esc(e.s) + ' → ' + esc(e.t) +
                '（' + esc(e.sn || "?") + ' → ' + esc(e.tn || "?") + '，' + esc(e.why) + '）');
            });
          });
          issues.push('<div class="note warn"><h3>' + inferred + ' 条端点靠坐标推断（生成器元数据）</h3><p>' + details.join('<br>') + '</p></div>');
        }
        if (textless) {
          issues.push('<div class="note warn"><h3>' + textless + ' 个节点没有文字</h3><p>源图里就是空白占位主题，已在画布上画成空心点，并在各 Excel 的 <span class="mono">node</span> 表里标为待核对。它们仍然占一行、参与树结构。</p></div>');
        }
        issues.push('<div class="note"><h3>重绘口径</h3><p>节点取自 <span class="mono">node</span> 表的每一行；父子关系只取 <span class="mono">relation</span> 表中以「父子」开头的行；位置取自 <span class="mono">layout</span> 表。切换「原始坐标」可以直接和源图版式对照。「推断端点」与「未连线」两列来自生成器元数据，浏览器端无法从节点行还原，因此不参与独立重算。</p></div>');
        els.notes.innerHTML = issues.join("");

        const links = els.checkBody.querySelectorAll("[data-file]");
        for (let i = 0; i < links.length; i++) {
          links[i].addEventListener("click", function (this: HTMLElement) {
            switchFile(Number(this.getAttribute("data-file")));
            setView("tree");
          });
        }
      }

      function setView(which: "tree" | "check"): void {
        const check = which === "check";
        els.checkView.classList.toggle("on", check);
        els.treeView.classList.toggle("off", check);
        document.querySelectorAll("[data-view]").forEach(function (b) {
          b.setAttribute("aria-pressed", b.getAttribute("data-view") === which ? "true" : "false");
        });
        if (check) { renderCheck(); }
        else { resizeCanvas(); }
      }

      function applyCollapseMode(mode: "three" | "all" | "trunk"): void {
        const t = fam();
        if (!t) return;
        if (mode === "three") {
          state.collapsed = baseCollapsed(t);
        } else if (mode === "all") {
          state.collapsed = new Set();
        } else {
          const s = new Set<string>();
          t.nodes.forEach(function (n) {
            if (n.depth >= 1 && n.children > 0) s.add(n.id);
          });
          state.collapsed = s;
        }
        state.selected = null;
        renderInspector(null);
        layout();
        fitView();
      }

      // interactions
      els.canvas.addEventListener("pointerdown", function (ev: PointerEvent) {
        if (ev.button !== 0) return;
        state.dragging = true;
        state.moved = false;
        state.startX = ev.clientX;
        state.startY = ev.clientY;
        state.startVX = state.view.x;
        state.startVY = state.view.y;
        els.canvas.classList.add("dragging");
        els.canvas.setPointerCapture(ev.pointerId);
      });

      els.canvas.addEventListener("pointermove", function (ev: PointerEvent) {
        if (state.dragging) {
          const dx = ev.clientX - state.startX;
          const dy = ev.clientY - state.startY;
          if (Math.abs(dx) + Math.abs(dy) > 3) state.moved = true;
          state.view.x = state.startVX + dx;
          state.view.y = state.startVY + dy;
          scheduleDraw();
          return;
        }
        let pt = worldPoint(ev);
        let hit = pick(pt);
        const n = hit ? hit.node : null;
        if ((n && n.id) !== (state.hover && state.hover.id)) {
          state.hover = n;
          els.canvas.style.cursor = hit && hit.badge ? "pointer" : (n ? "pointer" : "grab");
          scheduleDraw();
        }
      });

      function endDrag(ev: PointerEvent): void {
        if (!state.dragging) return;
        state.dragging = false;
        els.canvas.classList.remove("dragging");
        try { els.canvas.releasePointerCapture(ev.pointerId); } catch {}
      }

      els.canvas.addEventListener("pointerup", function (ev: PointerEvent) {
        const wasMoved = state.moved;
        endDrag(ev);
        if (wasMoved) return;
        let pt = worldPoint(ev);
        let hit = pick(pt);
        if (!hit) return;
        if (hit.badge) {
          toggleCollapsed(hit.node.id);
          return;
        }
        selectNode(hit.node);
      });

      els.canvas.addEventListener("pointercancel", endDrag);

      els.canvas.addEventListener("dblclick", function (ev: MouseEvent) {
        let pt = worldPoint(ev);
        const hit = pick(pt);
        if (!hit) return;
        if (hit.node._kids.length) {
          toggleCollapsed(hit.node.id);
        }
      });

      els.canvas.addEventListener("wheel", function (ev: WheelEvent) {
        ev.preventDefault();
        const pt = worldPoint(ev);
        const factor = Math.exp(-ev.deltaY * 0.0014);
        const k = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, state.view.k * factor));
        state.view.x = pt.sx - pt.x * k;
        state.view.y = pt.sy - pt.y * k;
        state.view.k = k;
        els.zoom.textContent = Math.round(k * 100) + "%";
        scheduleDraw();
      }, { passive: false });

      els.q.addEventListener("input", function (this: HTMLInputElement) {
        state.query = this.value;
        runSearch();
      });

      els.btnExpand.addEventListener("click", function () { applyCollapseMode("three"); });
      els.btnAll.addEventListener("click", function () { applyCollapseMode("all"); });
      els.btnCollapse.addEventListener("click", function () { applyCollapseMode("trunk"); });
      els.btnFit.addEventListener("click", fitView);
      els.btnCoord.addEventListener("click", function (this: HTMLButtonElement) {
        state.coord = !state.coord;
        this.setAttribute("aria-pressed", state.coord ? "true" : "false");
        state.selected = null;
        renderInspector(null);
        layout();
        fitView();
      });

      els.inspClose.addEventListener("click", function () { openInspector(false); });
      els.scrim.addEventListener("click", function () { openInspector(false); });

      // view tabs
      document.querySelectorAll("[data-view]").forEach(function (b) {
        b.addEventListener("click", function () { setView(b.getAttribute("data-view") as "tree" | "check"); });
      });

      window.addEventListener("resize", function () {
        resizeCanvas();
      });

      // boot
      els.genAt.textContent = "数据生成于 " + (DATA.generatedAt || "—");
      if (THEME_MISSING) {
        // theme.css 缺失：页面用中性灰阶继续显示，但配色与设计稿不一致，需要明确告知。
        els.statusText.textContent = "缺少 theme.css，已灰阶降级";
        els.statusText.parentElement?.classList.add("warn");
        els.empty.hidden = false;
        els.emptyText.textContent =
          "没有找到 theme.css，页面已用中性灰阶继续显示，但配色与设计稿不一致。" +
          "请把 theme.css 与 trees.html 放在同一目录（见 README.md）。";
      }
      renderFiles();
      resizeCanvas();
      switchFile(0);
      // 核对表不预热：它需要全部 8 份数据才能重算，boot 时触发就等于首屏全量加载。
      // 核对表在切到该视图时才按需载入（见 setView）。
      // 启动成功：trees.html 的兜底脚本据此判断「不需要显示失败面板」。
      window.PHY_BOOTED = true;
})();
