/** 素材上传请求总线：节点菜单等外部入口触发画布内的文件选择框。 */
const bus = new EventTarget();

export function requestUpload(nodeId: string | null) {
  bus.dispatchEvent(new CustomEvent('aiw:request-upload', { detail: nodeId }));
}

export function onUploadRequest(handler: (nodeId: string | null) => void): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<string | null>).detail ?? null;
    handler(detail);
  };
  bus.addEventListener('aiw:request-upload', listener);
  return () => bus.removeEventListener('aiw:request-upload', listener);
}
