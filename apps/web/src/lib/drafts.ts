/**
 * 断网时的本地草稿：按用户、项目、节点保存未提交文字。
 * 使用 IndexedDB，避免 localStorage 容量限制；不可用时静默降级为内存草稿。
 */

const DB_NAME = 'aiw-drafts';
const STORE = 'drafts';
const VERSION = 1;

export interface LocalDraft {
  userId: string;
  projectId: string;
  nodeId: string;
  text: string;
  updatedAt: number;
}

const memory = new Map<string, LocalDraft>();

function key(userId: string, projectId: string, nodeId: string) {
  return `${userId}|${projectId}|${nodeId}`;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
}

export async function saveDraft(draft: LocalDraft): Promise<void> {
  const k = key(draft.userId, draft.projectId, draft.nodeId);
  memory.set(k, draft);
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({ key: k, ...draft });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function listDrafts(userId: string, projectId: string): Promise<LocalDraft[]> {
  const out: LocalDraft[] = [];
  for (const draft of memory.values()) {
    if (draft.userId === userId && draft.projectId === projectId) out.push(draft);
  }
  const db = await openDb();
  if (!db) return out;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAll();
      req.onsuccess = () => {
        for (const row of req.result as Array<LocalDraft & { key: string }>) {
          if (row.userId === userId && row.projectId === projectId) {
            if (!out.some((d) => d.nodeId === row.nodeId)) out.push(row);
          }
        }
        resolve();
      };
      req.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
  return out;
}

export async function removeDraft(userId: string, projectId: string, nodeId: string): Promise<void> {
  const k = key(userId, projectId, nodeId);
  memory.delete(k);
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(k);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
