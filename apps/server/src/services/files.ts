import type { FileDTO } from '@aiw/contracts';
import type { AppContext } from '../context.js';
import type { AuthContext } from '../http.js';
import { ImageError, extForFormat, processImage, sha256, storageKeyFor } from '@aiw/storage';
import { AppError, err } from '@aiw/domain';
import { getProjectAccess, requireEditor } from './access.js';

function mapFile(r: any): FileDTO {
  return {
    id: r.id,
    projectId: r.project_id,
    sha256: r.sha256,
    mime: r.mime,
    bytes: Number(r.bytes),
    width: Number(r.width),
    height: Number(r.height),
    variants: r.variants,
    state: r.state,
    createdAt: new Date(r.created_at).toISOString()
  };
}

/** 上传：真实格式校验、解码、尺寸限制，按项目与摘要去重，写入后置为 staged。 */
export async function uploadFile(
  ctx: AppContext,
  auth: AuthContext,
  projectId: string,
  buffer: Buffer
): Promise<FileDTO> {
  await requireEditor(ctx, auth.userId, projectId);

  let processed;
  try {
    processed = await processImage(buffer, { maxBytes: ctx.cfg.maxUploadMib * 1024 * 1024, maxPixels: 40_000_000 });
  } catch (e) {
    if (e instanceof ImageError) {
      if (e.code === 'tooLarge') throw err.tooLarge(e.message);
      throw err.unprocessable(e.message);
    }
    throw e;
  }

  const sha = sha256(buffer);
  const existing = await ctx.pool.query('select * from files where project_id = $1 and sha256 = $2', [projectId, sha]);
  if (existing.rows[0]) return mapFile(existing.rows[0]);

  const ext = extForFormat(processed.format);
  const keys = {
    original: storageKeyFor(projectId, sha, 'original', ext),
    work: storageKeyFor(projectId, sha, 'work', ext),
    preview: storageKeyFor(projectId, sha, 'preview', ext),
    thumb: storageKeyFor(projectId, sha, 'thumb', ext)
  };

  // 先写暂存再原子转正：全部成功才登记文件记录
  await ctx.storage.write(keys.original, processed.original);
  try {
    await ctx.storage.write(keys.work, processed.work);
    await ctx.storage.write(keys.preview, processed.preview);
    await ctx.storage.write(keys.thumb, processed.thumb);
  } catch (e) {
    await Promise.all(Object.values(keys).map((k) => ctx.storage.remove(k).catch(() => undefined)));
    throw new AppError('INTERNAL', `写入图片失败：${(e as Error).message}`);
  }

  const previewMeta = { width: Math.min(processed.width, 1280), height: Math.min(processed.height, 1280) };
  const variants = {
    work: { key: keys.work, width: processed.width, height: processed.height },
    preview: { key: keys.preview, ...previewMeta },
    thumb: { key: keys.thumb, width: Math.min(processed.width, 384), height: Math.min(processed.height, 384) }
  };

  const res = await ctx.pool.query(
    `insert into files (project_id, sha256, storage_key, mime, bytes, width, height, variants, state, uploader_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,'staged',$9)
     on conflict (project_id, sha256) do update set project_id = excluded.project_id
     returning *`,
    [projectId, sha, keys.original, processed.mime, buffer.byteLength, processed.width, processed.height, JSON.stringify(variants), auth.userId]
  );
  return mapFile(res.rows[0]);
}

export type FileVariant = 'thumb' | 'preview' | 'original' | 'work';

/** 受权读取：按项目角色校验，私有缓存并设置 ETag。 */
export async function readFileVariant(
  ctx: AppContext,
  auth: AuthContext,
  fileId: string,
  variant: FileVariant
): Promise<{ buffer: Buffer; mime: string; etag: string }> {
  const res = await ctx.pool.query('select * from files where id = $1', [fileId]);
  const row = res.rows[0];
  if (!row) throw err.notFound('文件不存在');
  await getProjectAccess(ctx, auth.userId, row.project_id);

  const variants = row.variants as Record<string, { key: string }>;
  const key = variant === 'original' ? (row.storage_key as string) : variants[variant]?.key;
  if (!key) throw err.notFound('该文件没有此规格');
  const buffer = await ctx.storage.read(key);
  const mime = variant === 'original' || variant === 'work' ? (row.mime as string) : (row.mime as string);
  return { buffer, mime, etag: `"${row.sha256 as string}-${variant}"` };
}

/** 隔离无引用文件：staged 超过 24 小时且未被任何版本引用时清理。 */
export async function cleanupOrphanFiles(ctx: AppContext): Promise<number> {
  const res = await ctx.pool.query<{ id: string; storage_key: string; variants: Record<string, { key: string }> }>(
    `select f.id, f.storage_key, f.variants
       from files f
      where f.state = 'staged'
        and f.created_at < now() - interval '24 hours'
        and not exists (select 1 from versions v where v.file_id = f.id)`
  );
  for (const row of res.rows) {
    const keys = [row.storage_key, ...Object.values(row.variants ?? {}).map((v) => v.key)];
    for (const key of keys) await ctx.storage.remove(key).catch(() => undefined);
    await ctx.pool.query("update files set state = 'orphaned' where id = $1", [row.id]);
  }
  return res.rows.length;
}
