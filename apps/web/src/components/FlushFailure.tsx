import { useState } from 'react';
import type { DraftState } from '../state/types';
import { Button, Modal } from './ui';

/** 待保存命令未能提交时的兜底：允许复制本地草稿，避免内容丢失。 */
export function FlushFailureDialog({
  drafts,
  onClose
}: {
  drafts: Record<string, DraftState & { updatedAt: number }>;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const entries = Object.entries(drafts);

  const copy = async () => {
    const text = JSON.stringify(
      Object.fromEntries(entries.map(([nodeId, draft]) => [nodeId, { name: draft.name, params: draft.params, modelId: draft.modelId }])),
      null,
      2
    );
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={() => undefined}
      title="有待保存的修改未能提交"
      description="为了避免内容丢失，已停留在当前页面。你可以复制本地草稿后再切换。"
      footer={
        <>
          <Button onClick={() => void copy()}>{copied ? '草稿已复制' : '复制草稿'}</Button>
          <Button variant="primary" onClick={onClose}>
            知道了
          </Button>
        </>
      }
    >
      {entries.length === 0 ? (
        <p className="text-[12px] text-muted">没有可复制的草稿，失败原因通常是网络中断或节点被他人锁定。</p>
      ) : (
        <pre className="scroll-thin max-h-60 overflow-auto rounded border border-line bg-canvas-2 p-2 text-[11px] text-muted">
          {JSON.stringify(
            Object.fromEntries(entries.map(([nodeId, draft]) => [nodeId, { name: draft.name, params: draft.params }])),
            null,
            2
          )}
        </pre>
      )}
    </Modal>
  );
}
