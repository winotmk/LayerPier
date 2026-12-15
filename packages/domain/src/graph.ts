import type { EdgeMode, NodeEdit, NodeType } from '@aiw/contracts';
import { AppError } from './errors.js';

/** 生图参数和便签字段都是标量，逐个合并，避免覆盖其他成员的改动。 */
export function mergeParams(current: Record<string, unknown>, patch: NodeEdit['params']): Record<string, unknown> {
  const result = { ...current, ...patch };
  for (const key of Object.keys(patch ?? {})) {
    if (result[key] === null) delete result[key];
  }
  return result;
}

export interface GraphNode {
  id: string;
  type: NodeType;
  deletedAt: Date | string | null;
  currentVersionId?: string | null;
}

export interface GraphEdge {
  id: string;
  sourceId: string;
  targetId: string;
  position: number;
  mode: EdgeMode;
  pinnedVersionId: string | null;
  deletedAt: Date | string | null;
}

export const isActive = (e: { deletedAt: Date | string | null }) => e.deletedAt === null || e.deletedAt === undefined;

export function activeEdges(edges: GraphEdge[]): GraphEdge[] {
  return edges.filter(isActive);
}

export function activeNodes<T extends GraphNode>(nodes: T[]): T[] {
  return nodes.filter(isActive);
}

/** 图片来源：素材与生图节点可作为输入，便签不参与计算。 */
export function isImageSource(node: GraphNode | undefined): boolean {
  return !!node && (node.type === 'asset' || node.type === 'generate');
}

/** 解析一条边当前指向的版本：跟随取来源当前版本，固定取指定版本。 */
export function resolveEdgeVersion(edge: GraphEdge, source: GraphNode | undefined): string | null {
  if (edge.mode === 'pinned') return edge.pinnedVersionId ?? null;
  return source?.currentVersionId ?? null;
}

/** 从 start 出发沿入边向上游遍历，返回可达节点集合。 */
export function upstreamClosure(startId: string, edges: GraphEdge[]): Set<string> {
  const incoming = new Map<string, string[]>();
  for (const e of activeEdges(edges)) {
    const arr = incoming.get(e.targetId) ?? [];
    arr.push(e.sourceId);
    incoming.set(e.targetId, arr);
  }
  const seen = new Set<string>();
  const stack = [startId];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const src of incoming.get(cur) ?? []) {
      if (!seen.has(src)) {
        seen.add(src);
        stack.push(src);
      }
    }
  }
  return seen;
}

/** 拓扑排序（Kahn）。存在环时返回 null，由调用方拒绝该变更。 */
export function topologicalOrder(nodeIds: string[], edges: GraphEdge[]): string[] | null {
  const indeg = new Map<string, number>();
  const out = new Map<string, string[]>();
  for (const id of nodeIds) {
    indeg.set(id, 0);
    out.set(id, []);
  }
  for (const e of activeEdges(edges)) {
    if (!indeg.has(e.sourceId) || !indeg.has(e.targetId)) continue;
    out.get(e.sourceId)!.push(e.targetId);
    indeg.set(e.targetId, (indeg.get(e.targetId) ?? 0) + 1);
  }
  const queue = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const next of out.get(id) ?? []) {
      const d = (indeg.get(next) ?? 1) - 1;
      indeg.set(next, d);
      if (d === 0) queue.push(next);
    }
  }
  return order.length === nodeIds.length ? order : null;
}

export function hasCycle(nodeIds: string[], edges: GraphEdge[]): boolean {
  return topologicalOrder(nodeIds, edges) === null;
}

export interface ConnectCheck {
  nodes: GraphNode[];
  edges: GraphEdge[];
  sourceId: string;
  targetId: string;
  position?: number;
  mode?: EdgeMode;
  pinnedVersionId?: string | null;
}

/** 计划书 1.2 的边规则：自连、环路、重复来源同版本、非图片来源、输入位置冲突全部拒绝。 */
export function validateConnect(input: ConnectCheck): { position: number } {
  const { nodes, edges, sourceId, targetId } = input;
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const source = nodeById.get(sourceId);
  const target = nodeById.get(targetId);

  if (!source || !isActive(source)) throw new AppError('UNPROCESSABLE', '来源节点不存在或已删除');
  if (!target || !isActive(target)) throw new AppError('UNPROCESSABLE', '目标节点不存在或已删除');
  if (sourceId === targetId) throw new AppError('UNPROCESSABLE', '不能连接节点自身');
  if (!isImageSource(source)) throw new AppError('UNPROCESSABLE', '便签节点不能作为图片来源');
  if (target.type !== 'generate') throw new AppError('UNPROCESSABLE', '只有生图节点可以接收图片输入');

  const live = activeEdges(edges);
  if (topologicalOrder([...nodeById.keys()], [...live, { id: '__probe', sourceId, targetId, position: 0, mode: 'follow', pinnedVersionId: null, deletedAt: null }]) === null) {
    throw new AppError('UNPROCESSABLE', '该连接会形成环路');
  }

  const targetEdges = live.filter((e) => e.targetId === targetId);
  const newMode = input.mode ?? 'follow';
  const newVersion = newMode === 'pinned' ? (input.pinnedVersionId ?? null) : (source.currentVersionId ?? null);
  for (const e of targetEdges) {
    if (e.sourceId !== sourceId) continue;
    const existingVersion = resolveEdgeVersion(e, nodeById.get(e.sourceId));
    // 两条跟随边必然解析到同一版本；固定边按解析后的版本判断
    if (e.mode === 'follow' && newMode === 'follow') {
      throw new AppError('UNPROCESSABLE', '同一来源不能重复连接到该节点');
    }
    if (existingVersion !== null && existingVersion === newVersion) {
      throw new AppError('UNPROCESSABLE', '同一来源的同一版本不能重复连接到该节点');
    }
  }

  const used = new Set(targetEdges.map((e) => e.position));
  let position = input.position ?? 0;
  if (input.position === undefined || used.has(position)) {
    position = 0;
    while (used.has(position)) position += 1;
  } else if (position > targetEdges.length) {
    position = targetEdges.length;
  }
  return { position };
}

/** 重排必须提交全量边 ID 且集合相同。 */
export function validateReorder(targetEdges: GraphEdge[], edgeIds: string[]): GraphEdge[] {
  const live = targetEdges.filter(isActive);
  if (live.length !== edgeIds.length) {
    throw new AppError('UNPROCESSABLE', '重排必须提交该节点的全部输入边');
  }
  const byId = new Map(live.map((e) => [e.id, e]));
  const seen = new Set<string>();
  for (const id of edgeIds) {
    if (!byId.has(id)) throw new AppError('UNPROCESSABLE', '重排包含不属于该节点的边');
    if (seen.has(id)) throw new AppError('UNPROCESSABLE', '重排包含重复的边');
    seen.add(id);
  }
  return edgeIds.map((id, i) => ({ ...byId.get(id)!, position: i }));
}

/** 删除节点时受影响的下游节点（用于提示与锁检查）。 */
export function downstreamNodes(nodeId: string, edges: GraphEdge[]): string[] {
  const out = new Map<string, string[]>();
  for (const e of activeEdges(edges)) {
    const arr = out.get(e.sourceId) ?? [];
    arr.push(e.targetId);
    out.set(e.sourceId, arr);
  }
  const seen = new Set<string>();
  const stack = [nodeId];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const next of out.get(cur) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        stack.push(next);
      }
    }
  }
  return [...seen];
}
