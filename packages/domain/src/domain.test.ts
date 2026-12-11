import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { sha256Hex, sha256Bytes, toHex } from './sha256.js';
import { topologicalOrder, validateConnect, validateReorder, downstreamNodes, type GraphEdge, type GraphNode } from './graph.js';
import { computeInputSignature, computeNodeStatuses, type StatusEdge, type StatusNode, type StatusVersion } from './staleness.js';
import { incompatibleFields, normalizePrompt, validateParamsForModel } from './capabilities.js';
import type { ModelCapabilities } from '@aiw/contracts';

const caps: ModelCapabilities = {
  textToImage: true,
  imageToImage: true,
  maxReferenceImages: 3,
  allowedFormats: ['png', 'jpeg', 'webp'],
  sizes: [{ id: '1024x1024', label: '1:1', width: 1024, height: 1024 }],
  quality: [{ id: 'hd', label: '高清' }],
  maxOutputs: 4,
  supportsSeed: true,
  supportsNegativePrompt: true,
  supportsTransparentBackground: false,
  requiresExactSize: false,
  fitPolicy: 'scale'
};

const node = (id: string, type: 'asset' | 'generate' | 'note' = 'generate', extra: Partial<GraphNode> = {}): GraphNode => ({
  id,
  type,
  deletedAt: null,
  currentVersionId: null,
  ...extra
});

const edge = (id: string, sourceId: string, targetId: string, position = 0, extra: Partial<GraphEdge> = {}): GraphEdge => ({
  id,
  sourceId,
  targetId,
  position,
  mode: 'follow',
  pinnedVersionId: null,
  deletedAt: null,
  ...extra
});

describe('sha256', () => {
  it('与 node:crypto 结果一致', () => {
    for (const text of ['', 'abc', '中文提示词', 'a'.repeat(1000), 'x\ny\t z']) {
      expect(sha256Hex(text)).toBe(createHash('sha256').update(text).digest('hex'));
    }
  });

  it('长输入跨分组仍一致', () => {
    const text = '长'.repeat(500);
    expect(toHex(sha256Bytes(new TextEncoder().encode(text)))).toBe(createHash('sha256').update(text).digest('hex'));
  });
});

describe('图规则', () => {
  const nodes = [node('a', 'asset'), node('b'), node('c'), node('n', 'note')];

  it('拒绝自连、环路、非图片来源与非生图目标', () => {
    expect(() => validateConnect({ nodes, edges: [], sourceId: 'b', targetId: 'b' })).toThrow();
    expect(() => validateConnect({ nodes, edges: [edge('e1', 'a', 'b')], sourceId: 'c', targetId: 'a' })).toThrow();
    expect(() => validateConnect({ nodes, edges: [], sourceId: 'n', targetId: 'b' })).toThrow();
    expect(() => validateConnect({ nodes, edges: [], sourceId: 'a', targetId: 'n' })).toThrow();
  });

  it('拒绝重复来源与位置冲突，并自动分配空位', () => {
    const edges = [edge('e1', 'a', 'b', 0)];
    expect(() => validateConnect({ nodes, edges, sourceId: 'a', targetId: 'b' })).toThrow();
    expect(() => validateConnect({ nodes, edges, sourceId: 'c', targetId: 'b', position: 0 })).not.toThrow();
    const auto = validateConnect({ nodes, edges, sourceId: 'c', targetId: 'b' });
    expect(auto.position).toBe(1);
  });

  it('重排必须提交全量且集合相同', () => {
    const edges = [edge('e1', 'a', 'b', 0), edge('e2', 'c', 'b', 1)];
    expect(() => validateReorder(edges, ['e1'])).toThrow();
    expect(() => validateReorder(edges, ['e1', 'e1'])).toThrow();
    expect(() => validateReorder(edges, ['e1', 'e3'])).toThrow();
    const ordered = validateReorder(edges, ['e2', 'e1']);
    expect(ordered.map((e) => [e.id, e.position])).toEqual([
      ['e2', 0],
      ['e1', 1]
    ]);
  });

  it('拓扑排序与下游遍历', () => {
    const edges = [edge('e1', 'a', 'b'), edge('e2', 'b', 'c')];
    expect(topologicalOrder(['a', 'b', 'c'], edges)).toEqual(['a', 'b', 'c']);
    expect(topologicalOrder(['a', 'b', 'c'], [...edges, edge('e3', 'c', 'a')])).toBeNull();
    expect(downstreamNodes('a', edges).sort()).toEqual(['b', 'c']);
  });
});

describe('输入签名', () => {
  it('排除坐标、名称与时间，只随影响成图的输入变化', () => {
    const base = { prompt: '一只猫', count: 1, modelKey: 'rev1:model-a', inputs: [{ position: 0, versionId: 'v1', sha256: 's1' }] };
    const sig = computeInputSignature(base);
    expect(computeInputSignature({ ...base, prompt: '  一只猫  ' })).toBe(sig);
    expect(computeInputSignature({ ...base, prompt: '一只狗' })).not.toBe(sig);
    expect(computeInputSignature({ ...base, modelKey: 'rev2:model-a' })).not.toBe(sig);
    expect(computeInputSignature({ ...base, inputs: [{ position: 0, versionId: 'v2', sha256: 's2' }] })).not.toBe(sig);
  });

  it('按槽位顺序参与签名', () => {
    const a = computeInputSignature({
      prompt: 'x',
      count: 1,
      modelKey: 'm',
      inputs: [
        { position: 0, versionId: 'v1', sha256: 'a' },
        { position: 1, versionId: 'v2', sha256: 'b' }
      ]
    });
    const b = computeInputSignature({
      prompt: 'x',
      count: 1,
      modelKey: 'm',
      inputs: [
        { position: 1, versionId: 'v2', sha256: 'b' },
        { position: 0, versionId: 'v1', sha256: 'a' }
      ]
    });
    expect(a).toBe(b);
  });
});

describe('计划书 5.2 验收图', () => {
  const model = { id: 'm1', modelKey: 'rev1:model', enabled: true, capabilities: caps };

  function build(bCurrent: string, cCurrent: string | null, eCurrent: string | null) {
    const nodes: StatusNode[] = [
      { id: 'A', type: 'asset', name: '素材', params: {}, modelId: null, currentVersionId: 'Av1', deletedAt: null },
      { id: 'B', type: 'generate', name: '概念', params: { prompt: '概念', count: 1 }, modelId: 'm1', currentVersionId: bCurrent, deletedAt: null },
      { id: 'C', type: 'generate', name: '正面', params: { prompt: '正面', count: 1 }, modelId: 'm1', currentVersionId: cCurrent, deletedAt: null },
      { id: 'D', type: 'generate', name: '侧面', params: { prompt: '侧面', count: 1 }, modelId: 'm1', currentVersionId: 'Dv1', deletedAt: null },
      { id: 'E', type: 'generate', name: '精修', params: { prompt: '精修', count: 1 }, modelId: 'm1', currentVersionId: eCurrent, deletedAt: null }
    ];
    const edges: StatusEdge[] = [
      { id: 'eAB', sourceId: 'A', targetId: 'B', position: 0, mode: 'follow', pinnedVersionId: null, deletedAt: null },
      { id: 'eBC', sourceId: 'B', targetId: 'C', position: 0, mode: 'follow', pinnedVersionId: null, deletedAt: null },
      { id: 'eBD', sourceId: 'B', targetId: 'D', position: 0, mode: 'pinned', pinnedVersionId: 'Bv1', deletedAt: null },
      { id: 'eCE', sourceId: 'C', targetId: 'E', position: 0, mode: 'follow', pinnedVersionId: null, deletedAt: null }
    ];
    const versions: StatusVersion[] = [
      { id: 'Av1', nodeId: 'A', number: 1, inputHash: null, config: null, inputs: [] },
      {
        id: 'Bv1',
        nodeId: 'B',
        number: 1,
        inputHash: 'sig-b-v1',
        config: { prompt: '概念', count: 1, modelKey: 'rev1:model' },
        inputs: [{ position: 0, sourceVersionId: 'Av1' }]
      },
      {
        id: 'Bv2',
        nodeId: 'B',
        number: 2,
        inputHash: 'sig-b-v2',
        config: { prompt: '概念', count: 1, modelKey: 'rev1:model' },
        inputs: [{ position: 0, sourceVersionId: 'Av1' }]
      },
      {
        id: 'Cv1',
        nodeId: 'C',
        number: 1,
        inputHash: 'sig-c',
        config: { prompt: '正面', count: 1, modelKey: 'rev1:model' },
        inputs: [{ position: 0, sourceVersionId: 'Bv1' }]
      },
      {
        id: 'Dv1',
        nodeId: 'D',
        number: 1,
        inputHash: 'sig-d',
        config: { prompt: '侧面', count: 1, modelKey: 'rev1:model' },
        inputs: [{ position: 0, sourceVersionId: 'Bv1' }]
      },
      {
        id: 'Ev1',
        nodeId: 'E',
        number: 1,
        inputHash: 'sig-e',
        config: { prompt: '精修', count: 1, modelKey: 'rev1:model' },
        inputs: [{ position: 0, sourceVersionId: 'Cv1' }]
      }
    ];
    const models = new Map([['m1', model]]);
    const versionSha = new Map([
      ['Av1', 'sa'],
      ['Bv1', 'sb1'],
      ['Bv2', 'sb2'],
      ['Cv1', 'sc'],
      ['Dv1', 'sd'],
      ['Ev1', 'se']
    ]);
    return computeNodeStatuses({ nodes, edges, versions, models, versionSha });
  }

  it('B 切 v2：C 显示上游已更新，E 显示链未完成，D 保持正常', () => {
    const s = build('Bv2', 'Cv1', 'Ev1');
    expect(s.get('C')?.kind).toBe('upstreamUpdated');
    expect(s.get('E')?.kind).toBe('upstreamChainIncomplete');
    expect(s.get('D')?.kind).toBe('ok');
  });

  it('C 重跑后 E 显示上游已更新', () => {
    // C 的当前版本基于 Bv2 生成，E 仍基于 Cv1
    const nodes: StatusNode[] = [
      { id: 'A', type: 'asset', name: '素材', params: {}, modelId: null, currentVersionId: 'Av1', deletedAt: null },
      { id: 'B', type: 'generate', name: '概念', params: { prompt: '概念', count: 1 }, modelId: 'm1', currentVersionId: 'Bv2', deletedAt: null },
      { id: 'C', type: 'generate', name: '正面', params: { prompt: '正面', count: 1 }, modelId: 'm1', currentVersionId: 'Cv2', deletedAt: null },
      { id: 'E', type: 'generate', name: '精修', params: { prompt: '精修', count: 1 }, modelId: 'm1', currentVersionId: 'Ev1', deletedAt: null }
    ];
    const edges: StatusEdge[] = [
      { id: 'eAB', sourceId: 'A', targetId: 'B', position: 0, mode: 'follow', pinnedVersionId: null, deletedAt: null },
      { id: 'eBC', sourceId: 'B', targetId: 'C', position: 0, mode: 'follow', pinnedVersionId: null, deletedAt: null },
      { id: 'eCE', sourceId: 'C', targetId: 'E', position: 0, mode: 'follow', pinnedVersionId: null, deletedAt: null }
    ];
    const versions: StatusVersion[] = [
      { id: 'Av1', nodeId: 'A', number: 1, inputHash: null, config: null, inputs: [] },
      { id: 'Bv1', nodeId: 'B', number: 1, inputHash: null, config: { prompt: '概念', count: 1, modelKey: 'rev1:model' }, inputs: [{ position: 0, sourceVersionId: 'Av1' }] },
      { id: 'Bv2', nodeId: 'B', number: 2, inputHash: null, config: { prompt: '概念', count: 1, modelKey: 'rev1:model' }, inputs: [{ position: 0, sourceVersionId: 'Av1' }] },
      { id: 'Cv1', nodeId: 'C', number: 1, inputHash: null, config: { prompt: '正面', count: 1, modelKey: 'rev1:model' }, inputs: [{ position: 0, sourceVersionId: 'Bv1' }] },
      { id: 'Cv2', nodeId: 'C', number: 2, inputHash: null, config: { prompt: '正面', count: 1, modelKey: 'rev1:model' }, inputs: [{ position: 0, sourceVersionId: 'Bv2' }] },
      { id: 'Ev1', nodeId: 'E', number: 1, inputHash: null, config: { prompt: '精修', count: 1, modelKey: 'rev1:model' }, inputs: [{ position: 0, sourceVersionId: 'Cv1' }] }
    ];
    const s = computeNodeStatuses({
      nodes,
      edges,
      versions,
      models: new Map([['m1', model]]),
      versionSha: new Map([
        ['Av1', 'sa'],
        ['Bv1', 'sb1'],
        ['Bv2', 'sb2'],
        ['Cv1', 'sc1'],
        ['Cv2', 'sc2'],
        ['Ev1', 'se']
      ])
    });
    expect(s.get('C')?.kind).toBe('ok');
    expect(s.get('E')?.kind).toBe('upstreamUpdated');
  });

  it('B 切回 v1 能清除尚未重跑节点的提示', () => {
    const s = build('Bv1', 'Cv1', 'Ev1');
    expect(s.get('C')?.kind).toBe('ok');
    expect(s.get('E')?.kind).toBe('ok');
    expect(s.get('D')?.kind).toBe('ok');
  });

  it('参数草稿修改显示参数已改，且不影响上游', () => {
    const nodes: StatusNode[] = [
      { id: 'A', type: 'asset', name: '素材', params: {}, modelId: null, currentVersionId: 'Av1', deletedAt: null },
      { id: 'B', type: 'generate', name: '概念', params: { prompt: '改过的提示词', count: 1 }, modelId: 'm1', currentVersionId: 'Bv1', deletedAt: null }
    ];
    const edges: StatusEdge[] = [{ id: 'e1', sourceId: 'A', targetId: 'B', position: 0, mode: 'follow', pinnedVersionId: null, deletedAt: null }];
    const versions: StatusVersion[] = [
      { id: 'Av1', nodeId: 'A', number: 1, inputHash: null, config: null, inputs: [] },
      { id: 'Bv1', nodeId: 'B', number: 1, inputHash: 'sig', config: { prompt: '原提示词', count: 1, modelKey: 'rev1:model' }, inputs: [{ position: 0, sourceVersionId: 'Av1' }] }
    ];
    const s = computeNodeStatuses({
      nodes,
      edges,
      versions,
      models: new Map([['m1', model]]),
      versionSha: new Map([
        ['Av1', 'sa'],
        ['Bv1', 'sb']
      ])
    });
    expect(s.get('B')?.kind).toBe('paramsChanged');
    expect(s.get('B')?.draftDirty).toBe(true);
  });

  it('缺少模型或输入时标记配置无效与缺少输入', () => {
    const nodes: StatusNode[] = [
      { id: 'A', type: 'asset', name: '素材', params: {}, modelId: null, currentVersionId: null, deletedAt: null },
      { id: 'B', type: 'generate', name: '概念', params: { prompt: 'x', count: 1 }, modelId: null, currentVersionId: null, deletedAt: null },
      { id: 'C', type: 'generate', name: '下游', params: { prompt: 'y', count: 1 }, modelId: 'm1', currentVersionId: null, deletedAt: null }
    ];
    const edges: StatusEdge[] = [{ id: 'e1', sourceId: 'A', targetId: 'C', position: 0, mode: 'follow', pinnedVersionId: null, deletedAt: null }];
    const s = computeNodeStatuses({ nodes, edges, versions: [], models: new Map([['m1', model]]), versionSha: new Map() });
    expect(s.get('A')?.kind).toBe('needsGenerate');
    expect(s.get('B')?.kind).toBe('invalidConfig');
    expect(s.get('C')?.kind).toBe('missingInput');
  });
});

describe('参数与能力', () => {
  it('规范化提示词', () => {
    expect(normalizePrompt('  你好  \r\n世界  ')).toBe('你好\n世界');
  });

  it('列出切换模型后的不兼容项', () => {
    const issues = incompatibleFields({ prompt: 'x', count: 4, size: '2048x2048', negativePrompt: 'n', transparent: true }, { ...caps, maxOutputs: 2 }, 4);
    const fields = issues.map((i) => i.field);
    expect(fields).toContain('inputs');
    expect(fields).toContain('size');
    expect(fields).toContain('count');
    expect(fields).toContain('transparent');
  });

  it('校验失败时抛出可读错误', () => {
    expect(() => validateParamsForModel({ prompt: '', count: 1 }, caps, 0)).toThrow();
    expect(validateParamsForModel({ prompt: '猫', count: 2 }, caps, 0).count).toBe(2);
  });
});
