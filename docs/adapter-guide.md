# 新增供应商适配器指南

本文件说明如何为新的生图服务协议增加一个服务端适配器，包含接口定义、必须处理的错误分类、出站地址与体积限制，以及必须补齐的测试。

权威定义：`packages/providers/src/types.ts`（接口与错误类型）、`packages/providers/src/http.ts`（出站封装）、`packages/providers/src/registry.ts`（注册表）。现有实现：`mock.ts`、`openai.ts`、`gemini.ts`。

---

## 1. 适用范围

| 场景 | 处理方式 |
| --- | --- | --- |
| 同协议的**新地址**、**新模型** | 不写代码，在管理后台新建渠道 / 模型即可 |
| 协议不兼容（专有签名、异步轮询、特殊请求体） | **必须新增适配器**并补测试 |
| 只需要增加一个模型 ID | 后台录入 `externalId` + 勾选能力 + 发布 |

不要承诺「只填 URL 就通用」。不要猜测模型别名对应的真实模型 ID，真实 ID 以本部署账号为准。

---

## 2. 接口定义

```ts
export interface ImageAdapter {
  readonly protocol: Protocol;        // 必须与 contracts 的 ProtocolSchema 一致
  readonly adapterVersion: string;    // 写入版本快照，用于追溯

  /** 声明本适配器可实现的范围（管理员配置的能力必须落在此范围内）。 */
  limits(): AdapterLimits;

  /** 不计费配置检查：验证地址与鉴权配置是否可用。 */
  checkConfig(cfg: ChannelConfig, signal: AbortSignal): Promise<{ ok: boolean; message: string }>;

  /** 协议支持时读取候选模型列表。 */
  listModels(cfg: ChannelConfig, signal: AbortSignal): Promise<string[]>;

  /** 执行一次生成。 */
  generate(cfg: ChannelConfig, req: GenerateRequest): Promise<GenerateResult>;
}
```

### 2.1 AdapterLimits

```ts
interface AdapterLimits {
  supportsTextToImage: boolean;
  supportsImageToImage: boolean;
  maxReferenceImages: number;
  maxOutputs: number;
  supportsSeed: boolean;
  supportsNegativePrompt: boolean;
  supportsTransparentBackground: boolean;
  allowedFormats: ImageFormat[];   // 'png' | 'jpeg' | 'webp'
  sizeOptions: SizeOption[];       // { id, label, width?, height?, ratio? }
  qualityOptions: QualityOption[]; // { id, label }
}
```

管理员在后台勾选的能力会与 `limits()` 求**交集**（`apps/server/src/services/admin.ts` 的 `validateCapsAgainstAdapter`）。超出范围时后台保存直接返回 422，并逐条说明原因。

**注意**：`sizeOptions` 的 `id` 会直接成为 `GenerateParams.size` 的取值集合，必须与协议实际接受的尺寸标识一致（例如 Gemini 用 `1:1`、OpenAI 用 `1024x1024`）。

### 2.2 输入（GenerateRequest）

```ts
interface GenerateRequest {
  jobId: string;
  idempotencyKey: string;      // 形如 '<jobId>:<attempt>'，上游支持幂等时应透传
  externalModelId: string;     // 上游真实模型 ID
  capabilities: ModelCapabilities; // 管理员配置的能力（已校验）
  params: GenerateParams;      // 规范化后的参数
  images: ProviderImage[];     // 按槽位顺序排列的参考图，顺序与发给模型一致
  timeoutMs: number;
  signal: AbortSignal;         // 取消信号
}
```

- `params` 已经过 `validateParamsForModel` 校验，**不支持的字段已被拒绝**（不会以非法值发出）。
- `images` 是已去元数据、方向正确的工作图（`variants.work`）。
- `req.images` 的**顺序即语义**，参考图槽位与提示词里的「图 1 / 图 2」对应。

### 2.3 输出（GenerateResult）

```ts
interface GenerateResult {
  images: ProviderImage[];      // { data: Buffer, mime: string }
  upstreamId: string | null;    // 上游请求编号，便于对账
  usage: {
    images: number;
    reportedAmount: string | null;  // 实报金额；供应商不返回则为 null
    currency: string | null;
  };
  warnings: string[];           // 展示给用户的提示（如「结果通过短期链接下载」）
}
```

- 返回 0 张图片必须抛 `ProviderError('noImage', ...)`，**不要**返回空数组——空数组会被上游当作成功并留下无产物的任务。
- `reportedAmount` 为 `null` 时，系统按 `estimated` 记账，并在用量报表里单列「未知」。
- `warnings` 会写入任务的 `jobs.warnings` 并在事件中下发。

### 2.4 ChannelConfig

```ts
interface ChannelConfig {
  id: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;        // 当前修订的地址
  secret: string | null;  // 已用主密钥解密；渠道可能没有密钥
  timeoutMs: number;      // 来自 channel_revisions.limits
}
```

`secret` 由 Worker 用 `PROVIDER_MASTER_KEY` 解密后传入；**适配器不得把密钥写进日志、错误消息或返回值**。

---

## 3. 错误分类（必须处理）

适配器抛出的错误统一是 `ProviderError`：

```ts
new ProviderError(category, message, {
  retryable?: boolean,             // 是否可以自动重试
  definitelyNotDispatched?: boolean, // 是否**确定没有**外发给供应商
  retryAfterMs?: number,           // 供应商建议的重试等待
  httpStatus?: number,             // 上游 HTTP 状态
})
```

### 3.1 分类表

| category | 含义 | 典型来源 | 系统行为 |
| --- | --- | --- | --- |
| `auth` | 鉴权失败 | 401 / 403、密钥缺失 | **直接失败**，不重试（`definitive`） |
| `invalidParams` | 参数或配置非法 | 400 / 422、请求体不合法 | **直接失败**，不重试 |
| `contentRejected` | 内容被策略拦截 | 安全审核、屏蔽词 | **直接失败**，不重试 |
| `rateLimited` | 上游限流 | 429 | 可重试，**必须**尊重 `retryAfterMs` |
| `timeout` | 超时或被取消 | 超时、`AbortSignal` | 取决于 `definitelyNotDispatched` |
| `upstreamError` | 上游 5xx 或连接失败 | 500 / 502 / DNS 失败 | 取决于 `definitelyNotDispatched` |
| `noImage` | 没有可用图片 | 纯文字返回、空数组 | **直接失败**，不重试 |
| `unknown` | 未分类 | 其他状态码 | 视 `definitelyNotDispatched` |

### 3.2 definitelyNotDispatched —— 决定能否安全重试

这是**防止重复扣费**的关键开关：

- `definitelyNotDispatched: true` —— 请求确定没有到达供应商（或供应商明确未接单），可以自动重试，退避后重新入队。
- `definitelyNotDispatched: false`（默认）—— 请求可能已经到达供应商并已计费。此时**禁止**自动重试，任务进入 `unknown`，等待管理员核对。

判定参考：

| 场景 | definitelyNotDispatched | retryable |
| --- | --- | --- |
| DNS 解析失败 / 连接被拒（连接阶段就失败） | `true` | `true` |
| 请求构造阶段失败（本地序列化错误） | `true` | `true` |
| 429 且供应商明确未接单 | `true` | `true` |
| 401 / 403 / 400 / 422 | `true` | `false` |
| **发送后**超时 | `false` | — |
| 发送后收到未知 5xx | `false` | — |
| 读取响应体中途失败 | `false` | — |
| Worker 在外发后失联 | 由 Worker 判定为 `false` | — |

实现建议：

- 用 `packages/providers/src/http.ts` 的 `outbound()` 封装，它已经按上表区分了连接阶段失败（`definitelyNotDispatched: true`）与发送后失败（`false`）；
- 自己发请求时，务必在**真正发起 fetch 之前**捕获构造错误并标记 `true`；
- 绝不因为「感觉没成功」就标记 `true`。

### 3.3 HTTP 状态映射

`mapHttpError(status, headers, bodyText)` 已提供默认映射：

| 状态 | 映射 | definitelyNotDispatched | retryable |
| --- | --- | --- | --- |
| 401 / 403 | `auth` | `true` | `false` |
| 400 / 422 | `invalidParams` | `true` | `false` |
| 429 | `rateLimited`（读取 `Retry-After`） | `true` | `true` |
| ≥ 500 | `upstreamError` | `false` | `false` |
| 其它 | `unknown` | `false` | `false` |

错误消息只保留前 300 字符片段，**不要把上游完整响应回显给用户**。

### 3.4 重试与退避

由 Worker 统一处理（`apps/worker/src/index.ts` 的 `failJob`）：

- 最多 `MAX_ATTEMPTS = 3` 次尝试；
- 退避 = `min(60_000, 2000 × 2^(attempt-1)) + 随机 0–999 ms`；
- `rateLimited` 且上游给了 `Retry-After` 时优先用上游值；
- 兜底分类（`auth` / `invalidParams` / `contentRejected` / `noImage`）**直接失败并释放预留**，不重试。

适配器**不需要**自己实现重试循环。

---

## 4. 出站地址与体积限制

### 4.1 地址策略（assertAllowedUrl）

| 规则 | 说明 |
| --- | --- |
| 必须 HTTPS | 除非 `allowHttp` 且策略允许本机地址（仅开发 / 测试） |
| 主机白名单 | 必须在 `PROVIDER_ALLOWED_HOSTS` 内（逗号分隔，精确匹配主机名，不含端口） |
| 端口 | 仅 `443` / `80` |
| 重定向 | `redirect: 'manual'`，3xx 一律拒绝并记为 `upstreamError`（`definitelyNotDispatched: true`） |
| 本机地址 | 生产环境（`allowLocalUpstream = false`）一律拒绝 |

因此新增适配器**不需要**自己校验地址，但**必须**通过 `outbound()` 发起请求。

### 4.2 体积与时长限制

| 限制 | 值 | 位置 |
| --- | --- | --- |
| 单张图片下载上限 | `MAX_DOWNLOAD_BYTES = 20 MiB` | `packages/providers/src/http.ts` |
| 响应读取上限 | `MAX_DOWNLOAD_BYTES × 4 = 80 MiB` | `outbound()` 读取循环，超限即取消并抛 `upstreamError` |
| 单次生成结果上限 | 4 张 | `GenerateParamsSchema.count` 与 `caps.maxOutputs` 双重限制 |
| 默认请求超时 | 180 秒，可按渠道调整 | `channel_revisions.limits.timeoutMs`（范围 1000–600000 ms） |
| 模型列表 / 配置检查超时 | 15–20 秒 | 各适配器的 `checkConfig` / `listModels` 内部取 `min(cfg.timeoutMs, 15000|20000)` |
| 上游返回短期 URL 的二次拉取 | 30 秒超时，同样受地址白名单与体积上限约束 | `openai.ts` 的 `generate` |

### 4.3 参考图处理

- Worker 读取的是 `variants.work`（去元数据、方向正确、格式为 png / jpeg / webp）。
- 适配器负责把多张图按**槽位顺序**组织进请求体；需要 `multipart` 时用 `FormData` + `Blob`，并保留文件序号（如 `input-0.png`）。
- **当前未实现**：按 `capabilities.requiresExactSize` / `fitPolicy` 对参考图做缩放或补边。`packages/storage/src/image.ts` 提供了 `planFit` / `applyFit`，但**没有任何调用点**。如果你的协议要求精确尺寸，需要在适配器内调用 `applyFit`，或先补齐该链路（详见第 7 节）。

---

## 5. 逐步新增一个适配器

### 第 1 步：扩展协议枚举

三处需要同步（否则类型不匹配）：

| 文件 | 位置 |
| --- | --- |
| `packages/contracts/src/catalog.ts` | `CatalogModelSchema.protocol`：`z.enum(['openai-images','gemini','mock'])` |
| `packages/contracts/src/admin.ts` | `ProtocolSchema`：`z.enum([...])` |
| `packages/contracts/src/admin.ts` | `AdminChannelSchema.protocol` / `AdminModelSchema.protocol` 复用 `ProtocolSchema` |

数据库侧无需迁移：`channel_revisions.protocol` 的 CHECK 约束是 `('openai-images','gemini','mock')`，**新增协议必须写一条迁移**（如 `0004_channel_protocol_<name>.sql`）来扩展该 CHECK，否则保存渠道会被数据库拒绝。

### 第 2 步：实现适配器

新建 `packages/providers/src/<name>.ts`：

```ts
export class XxxAdapter implements ImageAdapter {
  readonly protocol = 'xxx' as const;      // 需要 Protocol 类型支持
  readonly adapterVersion = '1.0.0';

  constructor(private readonly deps: AdapterDeps) {}

  limits(): AdapterLimits {
    return {
      supportsTextToImage: true,
      supportsImageToImage: true,
      maxReferenceImages: 4,
      maxOutputs: 1,
      supportsSeed: false,
      supportsNegativePrompt: false,
      supportsTransparentBackground: false,
      allowedFormats: ['png','jpeg','webp'],
      sizeOptions: [{ id: '1:1', label: '1:1', ratio: '1:1', width: 1024, height: 1024 }],
      qualityOptions: []
    };
  }

  async checkConfig(cfg: ChannelConfig, signal: AbortSignal) {
    try {
      const res = await outbound({
        url: `${cfg.baseUrl.replace(/\/+$/, '')}/health`,
        init: { method: 'GET', headers: { authorization: `Bearer ${cfg.secret ?? ''}` } },
        policy: this.deps.policy,
        timeoutMs: Math.min(cfg.timeoutMs, 20000),
        signal,
        fetchImpl: this.deps.fetchImpl
      });
      if (res.status >= 400) {
        const e = mapHttpError(res.status, res.headers, res.body.toString('utf8'));
        return { ok: false, message: e.message };
      }
      return { ok: true, message: '鉴权与地址可用' };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }

  async listModels(cfg: ChannelConfig, signal: AbortSignal): Promise<string[]> { /* ... */ }

  async generate(cfg: ChannelConfig, req: GenerateRequest): Promise<GenerateResult> {
    // 1) 校验能力与输入
    // 2) 构造请求体（参考图按槽位顺序）
    // 3) outbound(...) 发起请求
    // 4) 解析响应 -> ProviderImage[]
    // 5) 异常一律转成 ProviderError
  }
}
```

### 第 3 步：注册

`packages/providers/src/registry.ts`：

```ts
map.set('xxx', new XxxAdapter(deps));
```

并在 `packages/providers/src/index.ts` 导出新文件。

### 第 4 步：数据迁移

扩展 `channel_revisions.protocol` 的 CHECK 约束（见第 1 步）。

### 第 5 步：测试

见第 6 节。

### 第 6 步：文档

- 在 `docs/node-registry.md` 之外，更新 `docs/adapter-guide.md`（本文件）的能力表；
- 更新 `docs/openapi.md` 若新增了端点；
- 更新 `apps/server/src/services/catalog.ts` 的 `TRANSFER_NOTE`，为新协议写明**数据会发送到哪里**（这是用户可见的数据边界提示）。

---

## 6. 必须补的测试

### 6.1 适配器单元测试

放在 `packages/providers/src/<name>.test.ts`（单元测试项目匹配 `packages/**/*.test.ts`）。

| 编号 | 场景 | 断言 |
| --- | --- | --- |
| P01 | `limits()` 返回值 | 与后台可选能力一致；尺寸 id 与协议一致 |
| P02 | `checkConfig` 地址不可达 | 返回 `{ ok: false }` 而**不是**抛异常（管理员界面要能展示原因） |
| P03 | `checkConfig` 鉴权失败 | `ok: false`，消息含「鉴权」 |
| P04 | `generate` 文生图 | 返回 N 张图片，`upstreamId` 有值，`usage.images` 正确 |
| P05 | `generate` 多参考图 | 请求体中图片顺序与 `req.images` 顺序一致（用注入的 `fetchImpl` 断言） |
| P06 | 上游返回 401 | 抛 `ProviderError`，`category === 'auth'`，`definitelyNotDispatched === true` |
| P07 | 上游返回 429 带 `Retry-After` | `category === 'rateLimited'`，`retryable === true`，`retryAfterMs` 正确换算为毫秒 |
| P08 | 上游返回 5xx | `category === 'upstreamError'`，`definitelyNotDispatched === false` |
| P09 | 上游只返回文字没有图片 | `category === 'noImage'` |
| P10 | 内容被拦截 | `category === 'contentRejected'` |
| P11 | 响应体积超限 | 抛 `upstreamError`（体积超限），不撑爆内存 |
| P12 | 返回短期 URL | 立即拉取并加入 `warnings`；拉取地址仍受白名单约束 |
| P13 | 超时 | `category === 'timeout'`，`definitelyNotDispatched === false` |
| P14 | 地址不在白名单 | `invalidParams`，请求**未发出** |

测试注入方式：`createAdapterRegistry({ policy, fetchImpl })`，`fetchImpl` 由测试提供（见 `packages/testkit/src/mock-upstream.ts` 的 `MockUpstream`，它会记录调用次数与脱敏输入摘要）。

### 6.2 需要回归的既有测试

| 编号 | 场景 | 断言 |
| --- | --- | --- |
| P20 | 后台保存能力超出适配器范围 | 422，`fieldErrors` 逐条说明 |
| P21 | 提交任务时参数与能力不兼容 | 422，`fieldErrors` 指出字段 |
| P22 | 任务在鉴权失败后 | 状态 `failed`，不重试，预留被释放 |
| P23 | 任务在 429 后 | 状态回到 `queued`，`next_run_at` 按退避推迟 |
| P24 | 发送后超时 | 状态 `unknown`，不自动重发 |

### 6.3 真实协议联调（首版必须记录）

计划书验收项 **A13** 要求：两种真实协议分别测试文生图与参考图，每种至少一个支持双能力的配置通过实测，记录**测试日期**与**请求编号摘要**。

记录模板（写入验收报告）：

| 协议 | 模型 | 能力 | 文生图 | 参考图 | 测试日期 | 请求编号摘要 |
| --- | --- | --- | --- | --- | --- | --- |
| openai-images | | | | | | |
| gemini | | | | | | |

**当前状态：两种真实协议都未联调**，只跑通了 mock 链路。不得把 mock 通过记为真实通过。

---

## 7. 当前实现的已知缺口

| 缺口 | 现状 | 影响 |
| --- | --- | --- |
| 参考图按目标尺寸缩放 / 补边 | `planFit` / `applyFit` 已在 `packages/storage/src/image.ts` 实现，但**无调用点**；参考图原样发送 | 声明了 `requiresExactSize` / `fitPolicy` 的模型，实际不会按目标尺寸处理输入图；「禁止静默裁剪」目前靠「不裁剪」默认行为兜底 |
| `effectiveParams` 未被使用 | `packages/domain/src/capabilities.ts` 定义了剔除不支持字段的函数，但没有调用点；各适配器自行处理 | 适配器若忘记剔除字段，可能发出协议不接受的参数 |
| `listModels` 无对外端点 | 三个适配器都实现了 `listModels`，但没有任何路由调用它；后台只能手工录入 `externalId` | 计划书第 6.1 节「协议支持时读取候选列表」的用户流程未打通 |
| 试生成不落独立存储 | `testModel` 的付费试生成只写 `model_test_runs` 记录，不写入独立受控存储与短保留期清理 | 计划书第 6.3 节「测试图片使用单独受控存储与短保留期」未完全实现 |
| `mock` 协议在生产可被选择 | 生产环境的 `allowLocalUpstream = false` 会拦掉本机与 HTTP，因此 `mock` 只能指向白名单内的 HTTPS 主机 | 不会误连到真实供应商，但建议在生产后台隐藏 `mock` 选项 |