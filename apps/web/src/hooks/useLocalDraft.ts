import { useEffect, useRef } from 'react';
import { useSession } from '../state/session';
import { useCanvasStore } from '../state/canvas';
import { listDrafts, removeDraft, saveDraft } from '../lib/drafts';

/**
 * 断网草稿：按用户、项目、节点把未提交文字写入 IndexedDB，
 * 恢复连接后提示并恢复草稿内容。
 */
export function useLocalDraft(nodeId: string, text: string, onRestore: (text: string) => void) {
  const userId = useSession().user?.id ?? '';
  const projectId = useCanvasStore((s) => s.projectId ?? '');
  const online = useCanvasStore((s) => s.online);
  const restoredRef = useRef(false);
  const restoreRef = useRef(onRestore);
  restoreRef.current = onRestore;

  useEffect(() => {
    if (!userId || !projectId || online) return;
    if (!text) return;
    void saveDraft({ userId, projectId, nodeId, text, updatedAt: Date.now() });
  }, [userId, projectId, nodeId, text, online]);

  useEffect(() => {
    if (!userId || !projectId) return;
    if (restoredRef.current) return;
    restoredRef.current = true;
    let cancelled = false;
    void listDrafts(userId, projectId).then((drafts) => {
      const local = drafts.find((d) => d.nodeId === nodeId);
      if (!local || cancelled) return;
      if (!local.text) {
        void removeDraft(userId, projectId, nodeId);
        return;
      }
      if (local.text === text) {
        void removeDraft(userId, projectId, nodeId);
        return;
      }
      restoreRef.current(local.text);
    });
    return () => {
      cancelled = true;
    };
  }, [userId, projectId, nodeId, text]);
}
