import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

const prodEnv = (extra: Record<string, string> = {}) => ({
  NODE_ENV: 'production',
  PUBLIC_ORIGIN: 'https://workbench.example.com',
  DATABASE_URL: 'postgres://aiw:secret@db:5432/aiw',
  SESSION_SECRET: 'a'.repeat(48),
  PROVIDER_MASTER_KEY: Buffer.alloc(32, 9).toString('base64'),
  FEISHU_APP_ID: 'cli_x',
  FEISHU_APP_SECRET: 's',
  FEISHU_TENANT_KEY: 't',
  ...extra
});

describe('配置校验', () => {
  it('生产配置完整时通过', () => {
    const cfg = loadConfig(prodEnv());
    expect(cfg.isProduction).toBe(true);
    expect(cfg.feishu.configured).toBe(true);
  });

  it('生产模式开启模拟身份直接拒绝启动', () => {
    expect(() => loadConfig(prodEnv({ AIW_DEV_MOCK_AUTH: 'true' }))).toThrow(ConfigError);
    try {
      loadConfig(prodEnv({ AIW_DEV_MOCK_AUTH: 'true' }));
    } catch (e) {
      expect((e as ConfigError).missing.join()).toContain('AIW_DEV_MOCK_AUTH');
    }
  });

  it('生产缺少密钥时报出配置项名称', () => {
    const env = prodEnv();
    delete (env as Record<string, string>).SESSION_SECRET;
    try {
      loadConfig(env);
      throw new Error('应当抛出');
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).missing).toContain('SESSION_SECRET');
    }
  });

  it('拒绝示例值与长度不足的密钥', () => {
    expect(() => loadConfig(prodEnv({ SESSION_SECRET: 'change-me' }))).toThrow(ConfigError);
    expect(() => loadConfig(prodEnv({ PROVIDER_MASTER_KEY: 'c2hvcnQ=' }))).toThrow(ConfigError);
  });

  it('生产要求 HTTPS 外部地址', () => {
    expect(() => loadConfig(prodEnv({ PUBLIC_ORIGIN: 'http://workbench.example.com' }))).toThrow(ConfigError);
  });

  it('开发模式提供默认值但不用于生产', () => {
    const cfg = loadConfig({ NODE_ENV: 'development', AIW_DEV_MOCK_AUTH: 'true' });
    expect(cfg.devMockAuth).toBe(true);
    expect(cfg.allowLocalUpstream).toBe(true);
  });
});
