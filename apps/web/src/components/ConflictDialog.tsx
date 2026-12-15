import { useState } from 'react';
import type { ConflictState } from '../state/types';
import { useCanvasStore } from '../state/canvas';
import { Button, Modal } from './ui';
import { uuid } from '../lib/ids';

/**
 * 冲突处理：保留远端 / 复制我的草稿 / 另建节点。
 * 不允许静默覆盖远端内容。
 */
export function ConflictDialog({ conflict }: { conflict: ConflictState | null }) {
  const store = useCanvasStore;
  const [copied, setCopied] = useState(false);

  if (!conflict) return null;

  const draft = conflict.nodeId ? store.getState().drafts[conflict.nodeId] : undefined;

  const copyDraft = async () => {
    if (!draft) return;
    const text = JSON.stringify({ name: draft.name, params: draft.params, modelId: draft.modelId }, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const keepRemote = () => {
    if (conflict.nodeId) store.getState().clearDraft(conflict.nodeId);
    store.getState().setConflict(null);
    void store.getState().reloadSnapshot();
  };

  const createSeparate = async () => {
    if (!conflict.nodeId || !draft) {
      keepRemote();
      return;
    }
    const node = store.getState().nodes.find((n) => n.id === conflict.nodeId);
    await store.getState().enqueue(
      'node.create',
      {
        id: uuid(),
        type: node?.type ?? 'generate',
        name: `${node?.name ?? '节点'}（冲突副本）`,
        x: (node?.x ?? 0) + 60,
        y: (node?.y ?? 0) + 60,
        params: draft.params,
        modelId: draft.modelId
      },
      { label: '冲突另建节点' }
    );
    store.getState().clearDraft(conflict.nodeId);
    store.getState().setConflict(null);
  };

  return (
    <Modal
      open
      onOpenChange={() => undefined}
      title="保存冲突"
      description="服务器上的内容已被他人修改。请选择处理方式，系统不会静默覆盖远端内容。"
      footer={
        <>
          <Button onClick={keepRemote}>保留远端</Button>
          <Button onClick={() => void copyDraft()}>{copied ? '草稿已复制' : '复制我的草稿'}</Button>
          <Button variant="primary" onClick={() => void createSeparate()}>
            另建节点
          </Button>
        </>
      }
    >
      <p className="mb-2 text-[12px] text-muted">{conflict.message}</p>
      {conflict.currentRev ? (
        <p className="mb-2 text-[11px] text-faint">
          服务器当前修订：{Object.entries(conflict.currentRev).map(([k, v]) => `${k.slice(0, 8)}=v${v}`).join('，')}
        </p>
      ) : null}
      {conflict.fieldErrors?.length ? (
        <ul className="mb-2 flex flex-col gap-1">
          {conflict.fieldErrors.map((f) => (
            <li key={f.field} className="text-[12px] text-warn">
              {f.field}：{f.message}
            </li>
          ))}
        </ul>
      ) : null}
      {draft ? (
        <pre className="scroll-thin max-h-40 overflow-auto rounded border border-line bg-canvas-2 p-2 text-[11px] text-muted">
          {JSON.stringify({ name: draft.name, params: draft.params }, null, 2)}
        </pre>
      ) : (
        <p className="text-[12px] text-faint">本地草稿已被清除，可从服务端重新加载最新内容。</p>
      )}
    </Modal>
  );
}
