import { loadConfig } from './config.js';
import { createPool } from '@aiw/db';
import { randomUUID } from 'node:crypto';

const [cmd, ...args] = process.argv.slice(2);

function arg(name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 ? args[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const pool = createPool({ url: cfg.databaseUrl, max: 2, applicationName: 'aiw-cli' });
  try {
    if (cmd === 'promote-admin') {
      const tenant = arg('tenant');
      const openId = arg('open-id');
      const userId = arg('user-id');
      if (!userId && !(tenant && openId)) {
        console.error('用法：promote-admin --tenant <tenant_key> --open-id <open_id> 或 --user-id <uuid>');
        process.exit(1);
      }
      const res = userId
        ? await pool.query('update users set platform_role = $2, updated_at = now() where id = $1 returning id, display_name', [userId, 'admin'])
        : await pool.query(
            'update users set platform_role = $3, updated_at = now() where tenant_key = $1 and open_id = $2 returning id, display_name',
            [tenant, openId, 'admin']
          );
      if (!res.rows[0]) {
        console.error('未找到已登录的账号，请先让该用户登录一次');
        process.exit(1);
      }
      await pool.query(
        `insert into audit_logs (actor_id, action, resource_type, resource_id, redacted_diff)
         values (null, 'admin.promote', 'user', $1, $2)`,
        [res.rows[0].id, JSON.stringify({ via: 'cli' })]
      );
      console.log(JSON.stringify({ promoted: res.rows[0] }));
      return;
    }

    if (cmd === 'seed-dev') {
      const baseUrl = arg('mock-base-url') ?? 'http://127.0.0.1:8790';
      const channelName = arg('channel-name') ?? '本地模拟渠道';
      const alias = arg('alias') ?? '模拟生图模型';
      const existing = await pool.query('select id from channels where name = $1', [channelName]);
      let channelId = existing.rows[0]?.id as string | undefined;
      if (!channelId) {
        const ch = await pool.query<{ id: string }>(
          'insert into channels (name, enabled, current_revision) values ($1, true, 1) returning id',
          [channelName]
        );
        channelId = ch.rows[0]!.id;
        await pool.query(
          `insert into channel_revisions (channel_id, revision, protocol, base_url, limits)
           values ($1, 1, 'mock', $2, $3)`,
          [channelId, baseUrl, JSON.stringify({ timeoutMs: 180000, concurrency: 2, requestsPerMinute: 60 })]
        );
      }
      const modelExists = await pool.query('select id from models where channel_id = $1 and alias = $2', [channelId, alias]);
      if (!modelExists.rows[0]) {
        const model = await pool.query<{ id: string }>(
          'insert into models (channel_id, alias, enabled, published, sort) values ($1,$2,true,true,10) returning id',
          [channelId, alias]
        );
        const caps = {
          textToImage: true,
          imageToImage: true,
          maxReferenceImages: 4,
          allowedFormats: ['png', 'jpeg', 'webp'],
          sizes: [
            { id: '1024x1024', label: '1:1 · 1024×1024', width: 1024, height: 1024, ratio: '1:1' },
            { id: '1536x1024', label: '3:2 · 1536×1024', width: 1536, height: 1024, ratio: '3:2' },
            { id: '1024x1536', label: '2:3 · 1024×1536', width: 1024, height: 1536, ratio: '2:3' }
          ],
          quality: [
            { id: 'standard', label: '标准' },
            { id: 'hd', label: '高清' }
          ],
          maxOutputs: 4,
          supportsSeed: true,
          supportsNegativePrompt: true,
          supportsTransparentBackground: true,
          requiresExactSize: false,
          fitPolicy: 'scale'
        };
        const rev = await pool.query<{ id: string }>(
          `insert into model_revisions (model_id, revision, external_id, capabilities, defaults, price, adapter_version)
           values ($1, 1, 'mock-image-1', $2, $3, $4, '1.0.0') returning id`,
          [model.rows[0]!.id, JSON.stringify(caps), JSON.stringify({ size: '1024x1024', count: 1 }), JSON.stringify({ amount: '0.04', currency: 'USD', unit: 'image' })]
        );
        await pool.query('update models set current_revision = $2 where id = $1', [model.rows[0]!.id, rev.rows[0]!.id]);
      }
      console.log(JSON.stringify({ channelId, ok: true }));
      return;
    }

    if (cmd === 'create-dev-user') {
      const openId = arg('open-id') ?? `dev-${randomUUID().slice(0, 8)}`;
      const name = arg('name') ?? '开发用户';
      const admin = args.includes('--admin');
      const res = await pool.query<{ id: string }>(
        `insert into users (tenant_key, app_id, open_id, display_name, account_tag, platform_role)
         values ($1,$2,$3,$4,$5,$6)
         on conflict (tenant_key, app_id, open_id) do update set display_name = excluded.display_name
         returning id`,
        [cfg.feishu.tenantKey || 'dev-tenant', cfg.feishu.appId || 'dev-app', openId, name, openId.slice(-6), admin ? 'admin' : 'member']
      );
      console.log(JSON.stringify({ userId: res.rows[0]!.id, openId }));
      return;
    }

    console.error('可用命令：promote-admin、seed-dev、create-dev-user');
    process.exit(1);
  } finally {
    await pool.end();
  }
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
