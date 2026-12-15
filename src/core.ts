/**
 * 前后端共用的纯逻辑：不依赖 DOM，也不依赖 Node API。
 *
 * 编译产物 src/core.js 同时服务两个运行环境：
 *   - 浏览器：trees.html 在 app.js 之前以经典 <script> 加载，结果挂在 window.PhyCore；
 *   - 生成器：tools/generate_data.ts 副作用 import 后从 globalThis.PhyCore 取。
 *
 * 只放「两边必须逐字一致」的算法。任一环境特有的逻辑（DOM、文件系统）不要放进这里。
 */

interface CycleScan<T> {
  /** 环的个数；同一个环只计一次 */
  count: number;
  /** 节点 → 环编号；-1 表示不在环上（包括汇入环的尾巴） */
  ring: Map<T, number>;
  /** 真正处于环上的节点（不含尾巴），供页面标记 _cycle */
  members: T[];
}

interface PhyCoreApi {
  /**
   * 统计父子关系中的环；parentOf 返回 null 表示无父（根）。
   * 沿父链回溯，走到同一环上的节点只计一次；越界/断链按无父处理。
   */
  countCycles<T>(nodes: readonly T[], parentOf: (node: T) => T | null): CycleScan<T>;
  /** 契约规定 fill 是 6/8 位 hex；校验后才允许进入 style 属性。 */
  isHexColor(value: unknown): boolean;
}

/** core.ts 是非模块脚本：interface / var 声明对同一编译单元的其它文件可见。 */
// oxlint-disable-next-line no-unused-vars -- 供 app.ts / generate_data.ts 跨文件引用
declare var PhyCore: PhyCoreApi;

(function () {
  "use strict";

  function countCycles<T>(nodes: readonly T[], parentOf: (node: T) => T | null): CycleScan<T> {
    const ring = new Map<T, number>();
    const members: T[] = [];
    const known = new Set<T>(nodes);
    let count = 0;

    for (let i = 0; i < nodes.length; i++) {
      const start = nodes[i];
      if (ring.has(start)) continue;
      const path: T[] = [];
      const onPath = new Set<T>();
      let cur: T | null = start;
      let hitRing: number | null = null;
      let hitNode: T | null = null;

      // 走到无父即结束；回到本次路径上的节点说明发现新环；
      // 走到已编号的节点说明汇入既有环，不重复计数。父引用若不在节点集里按断链处理。
      while (cur !== null && known.has(cur)) {
        if (ring.has(cur)) { hitRing = ring.get(cur) ?? null; break; }
        if (onPath.has(cur)) { hitNode = cur; break; }
        onPath.add(cur);
        path.push(cur);
        cur = parentOf(cur);
      }

      if (hitNode !== null) {
        const at = path.indexOf(hitNode);
        const ringId = count++;
        for (const m of path.slice(at)) { ring.set(m, ringId); members.push(m); }
        for (const m of path.slice(0, at)) ring.set(m, ringId);
      } else if (hitRing !== null) {
        for (const m of path) ring.set(m, hitRing);
      } else {
        for (const m of path) ring.set(m, -1);
      }
    }
    return { count, ring, members };
  }

  function isHexColor(value: unknown): boolean {
    return /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(String(value == null ? "" : value));
  }

  const api: PhyCoreApi = { countCycles, isHexColor };
  (globalThis as typeof globalThis & { PhyCore: PhyCoreApi }).PhyCore = api;
})();
