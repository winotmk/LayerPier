import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, resolve, sep } from 'node:path';

/** 图片读写接口：首版本地持久卷，日后可挂 S3 或 OSS。 */
export interface Storage {
  write(key: string, data: Buffer): Promise<void>;
  read(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
  size(key: string): Promise<number>;
  remove(key: string): Promise<void>;
  /** 原子转正：暂存文件校验通过后移动到正式路径。 */
  promote(stagedKey: string, finalKey: string): Promise<void>;
  freeSpace(): Promise<{ free: number; total: number } | null>;
}

export class LocalStorage implements Storage {
  constructor(private readonly root: string) {}

  private resolveKey(key: string): string {
    const target = resolve(this.root, normalize(key));
    const rootResolved = resolve(this.root);
    if (target !== rootResolved && !target.startsWith(rootResolved + sep)) {
      throw new Error('非法的存储路径');
    }
    return target;
  }

  async write(key: string, data: Buffer): Promise<void> {
    const target = this.resolveKey(key);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, data);
    await rename(tmp, target);
  }

  async read(key: string): Promise<Buffer> {
    return readFile(this.resolveKey(key));
  }

  async exists(key: string): Promise<boolean> {
    try {
      await stat(this.resolveKey(key));
      return true;
    } catch {
      return false;
    }
  }

  async size(key: string): Promise<number> {
    return (await stat(this.resolveKey(key))).size;
  }

  async remove(key: string): Promise<void> {
    await rm(this.resolveKey(key), { force: true });
  }

  async promote(stagedKey: string, finalKey: string): Promise<void> {
    const from = this.resolveKey(stagedKey);
    const to = this.resolveKey(finalKey);
    await mkdir(dirname(to), { recursive: true });
    await rename(from, to);
  }

  async freeSpace(): Promise<{ free: number; total: number } | null> {
    try {
      const { statfs } = await import('node:fs/promises');
      const s = await statfs(this.root);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    } catch {
      return null;
    }
  }
}

export function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function storageKeyFor(projectId: string, sha: string, variant: 'original' | 'work' | 'preview' | 'thumb', ext: string): string {
  return join('projects', projectId, sha.slice(0, 2), sha, `${variant}.${ext}`);
}

export function stagedKeyFor(projectId: string, sha: string, ext: string): string {
  return join('staging', projectId, `${sha}.${ext}`);
}
