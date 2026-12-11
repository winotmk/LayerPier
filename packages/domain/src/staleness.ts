import type { EdgeMode, ModelCapabilities, NodeStatus, NodeType } from '@aiw/contracts';
import { normalizeParams, normalizePrompt } from './capabilities.js';
import { resolveEdgeVersion } from './graph.js';
import { sha256Hex } from './sha256.js';

export interface StatusNode {
  id: string;
  type: NodeType;
  name: string;
  params: Record<string, unknown>;
  modelId: string | null;
  currentVersionId: string | null;
  deletedAt: string | null;
}

export interface StatusEdge {
  id: string;
  sourceId: string;
  targetId: string;
  position: number;
  mode: EdgeMode;
  pinnedVersionId: string | null;
  deletedAt: string | null;
}

export interface StatusVersion {
  id: string;
  nodeId: string;
  number: number;
  inputHash: string | null;
  config: {
    prompt: string;
    negativePrompt?: string;
    size?: string;
    quality?: string;
    count: number;
    seed?: number;
    transparent?: boolean;
    modelKey: string;
  } | null;
  inputs: Array<{ position: number; sourceVersionId: string }>;
}

export interface StatusModel {
  id: string;
  modelKey: string;
  enabled: boolean;
  capabilities: ModelCapabilities;
}

export interface StatusInput {
  nodes: StatusNode[];
  edges: StatusEdge[];
  versions: StatusVersion[];
  models: Map<string, StatusModel>;
  /** versionId -> 文件内容摘要，用于签名。 */
  versionSha: Map<string, string>;
}

export interface SignatureInput {
  prompt: string;
  negativePrompt?: string;
  size?: string;
  quality?: string;
  count: number;
  seed?: number;
  transparent?: boolean;
  /** 模型配置修订标识：排除价格、显示名与密钥。 */
  modelKey: string;
  inputs: Array<{ position: number; versionId: string; sha256: string }>;
}

/**
 * 计划书 5.2 的输入签名：规范化提示词、模型配置修订、影响成图的参数、
 * 按槽位排序的输入版本 ID 与内容摘要。坐标、节点名、时间、密钥、显示名与价格不参与。
 */
export function computeInputSignature(input: SignatureInput): string {
  const canonical = JSON.stringify({
    p: normalizePrompt(input.prompt),
    n: input.negativePrompt ? normalizePrompt(input.negativePrompt) : null,
    s: input.size ?? null,
    q: input.quality ?? null,
    c: input.count,
    sd: input.seed ?? null,
    t: input.transparent ?? false,
    m: input.modelKey,
    i: [...input.inputs].sort((a, b) => a.position - b.position).map((i) => [i.position, i.versionId, i.sha256])
  });
  return sha256Hex(canonical);
}

type ReasonKind = NodeStatus['reasons'][number]['kind'];

interface Internal {
  status: NodeStatus;
  ok: boolean;
  earliestPending: string | null;
}

function readParams(params: Record<string, unknown>) {
  return normalizeParams({
    prompt: typeof params.prompt === 'string' ? params.prompt : '',
    negativePrompt: typeof params.negativePrompt === 'string' ? params.negativePrompt : undefined,
    size: typeof params.size === 'string' ? params.size : undefined,
    quality: typeof params.quality === 'string' ? params.quality : undefined,
    count: typeof params.count === 'number' ? params.count : 1,
    seed: typeof params.seed === 'number' ? params.seed : undefined,
    transparent: typeof params.transparent === 'boolean' ? params.transparent : undefined
  });
}

function paramsDifferFromConfig(
  params: ReturnType<typeof readParams>,
  modelKey: string | null,
  config: NonNullable<StatusVersion['config']>
): boolean {
  if (modelKey !== config.modelKey) return true;
  if (params.prompt !== normalizePrompt(config.prompt)) return true;
  if ((params.negativePrompt ?? '') !== (config.negativePrompt ? normalizePrompt(config.negativePrompt) : '')) return true;
  if ((params.size ?? null) !== (config.size ?? null)) return true;
  if ((params.quality ?? null) !== (config.quality ?? null)) return true;
  if (params.count !== config.count) return true;
  if ((params.seed ?? null) !== (config.seed ?? null)) return true;
  if ((params.transparent ?? false) !== (config.transparent ?? false)) return true;
  return false;
}

/**
 * 计算每个节点的失效状态。按拓扑顺序传播：
 * 链未完成 > 直接更新 > 参数已改 > 正常，同时保留所有原因。
 */
export function computeNodeStatuses(input: StatusInput): Map<string, NodeStatus> {
  const nodeById = new Map(input.nodes.map((n) => [n.id, n]));
  const versionById = new Map(input.versions.map((v) => [v.id, v]));
  const liveEdges = input.edges.filter((e) => e.deletedAt === null);
  const liveNodes = input.nodes.filter((n) => n.deletedAt === null);

  const incoming = new Map<string, StatusEdge[]>();
  for (const n of liveNodes) incoming.set(n.id, []);
  for (const e of liveEdges) incoming.get(e.targetId)?.push(e);
  for (const arr of incoming.values()) arr.sort((a, b) => a.position - b.position);

  // 拓扑顺序；出现环（理论上不会）时退化为原顺序，避免整图不可用。
  const indeg = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const n of liveNodes) {
    indeg.set(n.id, 0);
    outgoing.set(n.id, []);
  }
  for (const e of liveEdges) {
    if (!indeg.has(e.sourceId) || !indeg.has(e.targetId)) continue;
    outgoing.get(e.sourceId)!.push(e.targetId);
    indeg.set(e.targetId, (indeg.get(e.targetId) ?? 0) + 1);
  }
  const queue = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const next of outgoing.get(id) ?? []) {
      const d = (indeg.get(next) ?? 1) - 1;
      indeg.set(next, d);
      if (d === 0) queue.push(next);
    }
  }
  if (order.length !== liveNodes.length) {
    for (const n of liveNodes) if (!order.includes(n.id)) order.push(n.id);
  }

  const internal = new Map<string, Internal>();

  for (const id of order) {
    const node = nodeById.get(id)!;
    const reasons: NodeStatus['reasons'] = [];
    const inEdges = incoming.get(id) ?? [];
    const curVer = node.currentVersionId ? versionById.get(node.currentVersionId) : undefined;
    let earliestPending: string | null = null;

    if (node.type === 'note') {
      internal.set(id, { status: baseStatus(id, 'ok', [], null, curVer?.inputHash ?? null, false), ok: true, earliestPending: null });
      continue;
    }

    if (node.type === 'asset') {
      if (!curVer) {
        reasons.push({ kind: 'needsGenerate', message: '尚未上传图片' });
        internal.set(id, { status: baseStatus(id, 'needsGenerate', reasons, null, null, false), ok: false, earliestPending: id });
      } else {
        internal.set(id, { status: baseStatus(id, 'ok', [], null, curVer.inputHash ?? null, false), ok: true, earliestPending: null });
      }
      continue;
    }

    const model = node.modelId ? input.models.get(node.modelId) : undefined;
    const params = readParams(node.params);

    // 1) 配置与输入是否可运行
    let blocking: ReasonKind | null = null;
    if (!model) {
      blocking = 'invalidConfig';
      reasons.push({ kind: 'invalidConfig', message: '尚未选择模型' });
    } else if (!model.enabled) {
      blocking = 'invalidConfig';
      reasons.push({ kind: 'invalidConfig', message: '所选模型已停用，请更换' });
    } else if (inEdges.length > 0 && !model.capabilities.imageToImage) {
      blocking = 'invalidConfig';
      reasons.push({ kind: 'invalidConfig', message: '所选模型不支持参考图' });
    } else if (inEdges.length === 0 && !model.capabilities.textToImage) {
      blocking = 'invalidConfig';
      reasons.push({ kind: 'invalidConfig', message: '所选模型不支持文生图' });
    } else if (inEdges.length > model.capabilities.maxReferenceImages) {
      blocking = 'invalidConfig';
      reasons.push({
        kind: 'invalidConfig',
        message: `参考图超过模型上限 ${model.capabilities.maxReferenceImages} 张`
      });
    }

    const resolved = inEdges.map((e) => ({
      edge: e,
      source: nodeById.get(e.sourceId),
      versionId: resolveEdgeVersion(e, nodeById.get(e.sourceId))
    }));

    if (!blocking) {
      for (const r of resolved) {
        if (r.versionId === null) {
          blocking = 'missingInput';
          reasons.push({
            kind: 'missingInput',
            message: `参考图尚未就绪：${r.source?.name ?? '来源节点'}`,
            nodeId: r.edge.sourceId
          });
        }
      }
    }

    // 2) 上游链是否完成（仅跟随边；固定边截断失效传播）
    for (const r of resolved) {
      if (r.edge.mode !== 'follow') continue;
      const src = internal.get(r.edge.sourceId);
      if (src && !src.ok) {
        const pending = src.earliestPending ?? r.edge.sourceId;
        if (!earliestPending) earliestPending = pending;
        reasons.push({
          kind: 'upstreamChainIncomplete',
          message: `上游链未完成：${nodeById.get(pending)?.name ?? '上游节点'} 尚未按最新输入生成`,
          nodeId: pending
        });
      }
    }

    // 3) 输入是否与当前版本记录一致
    let directUpdated = false;
    let referenceChanged = false;
    if (curVer) {
      const recorded = new Map(curVer.inputs.map((i) => [i.position, i.sourceVersionId]));
      for (const r of resolved) {
        const recordedVersion = recorded.get(r.edge.position) ?? null;
        if (r.versionId === recordedVersion) continue;
        const ver = r.versionId ? versionById.get(r.versionId) : undefined;
        const label = `${r.source?.name ?? '来源'}${ver ? ` v${ver.number}` : ''}`;
        if (r.edge.mode === 'follow') {
          directUpdated = true;
          reasons.push({ kind: 'upstreamUpdated', message: `上游已更新：${label}`, nodeId: r.edge.sourceId });
        } else {
          referenceChanged = true;
          reasons.push({ kind: 'paramsChanged', message: `输入引用已变更：${label}`, nodeId: r.edge.sourceId });
        }
      }
      if (recorded.size !== resolved.length) {
        referenceChanged = true;
        reasons.push({ kind: 'paramsChanged', message: '输入数量与当前版本不一致' });
      }
    }

    // 4) 参数草稿是否与当前版本不同
    let draftDirty = false;
    if (curVer?.config) {
      draftDirty = paramsDifferFromConfig(params, model?.modelKey ?? null, curVer.config);
      if (draftDirty) reasons.push({ kind: 'paramsChanged', message: '参数已修改，尚未重新生成' });
    }

    let signature: string | null = null;
    if (model && !blocking && resolved.every((r) => r.versionId !== null)) {
      signature = computeInputSignature({
        ...params,
        modelKey: model.modelKey,
        inputs: resolved.map((r) => ({
          position: r.edge.position,
          versionId: r.versionId!,
          sha256: input.versionSha.get(r.versionId!) ?? ''
        }))
      });
    }

    let kind: NodeStatus['kind'];
    if (blocking === 'invalidConfig') kind = 'invalidConfig';
    else if (blocking === 'missingInput') kind = 'missingInput';
    else if (!curVer) kind = 'needsGenerate';
    else if (reasons.some((r) => r.kind === 'upstreamChainIncomplete')) kind = 'upstreamChainIncomplete';
    else if (directUpdated) kind = 'upstreamUpdated';
    else if (referenceChanged || draftDirty) kind = 'paramsChanged';
    else kind = 'ok';

    if (!curVer) reasons.push({ kind: 'needsGenerate', message: '尚未生成' });
    if (kind !== 'ok' && !earliestPending) earliestPending = id;

    internal.set(id, {
      status: baseStatus(id, kind, reasons, signature, curVer?.inputHash ?? null, draftDirty),
      ok: kind === 'ok',
      earliestPending
    });
  }

  const result = new Map<string, NodeStatus>();
  for (const n of input.nodes) {
    const found = internal.get(n.id);
    if (found) result.set(n.id, found.status);
  }
  return result;
}

function baseStatus(
  nodeId: string,
  kind: NodeStatus['kind'],
  reasons: NodeStatus['reasons'],
  inputSignature: string | null,
  currentVersionInputHash: string | null,
  draftDirty: boolean
): NodeStatus {
  return { nodeId, kind, reasons, inputSignature, currentVersionInputHash, draftDirty };
}
