/** 浏览器可用的 UUID v4（crypto.randomUUID 在旧浏览器缺失时回退）。 */
export function uuid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 浏览器标签页标识：租约绑定用户与标签页。 */
export function tabId(): string {
  const key = 'aiw.tabId';
  try {
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    const value = uuid();
    sessionStorage.setItem(key, value);
    return value;
  } catch {
    return uuid();
  }
}
