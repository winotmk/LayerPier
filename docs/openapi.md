# 接口清单（OpenAPI 说明）

按实际路由整理。**本文件不是机器可读的 OpenAPI 描述文件**，而是与代码一一对应的人读清单；若要生成 OpenAPI 文档，请从 `packages/contracts/src/*.ts` 的 Zod schema 导出。

路由实现位置：`apps/server/src/routes/*.ts`；契约定义：`packages/contracts/src/*.ts`。

---

## 1. 统一约定

### 1.1 前缀

- 业务接口统一前缀：`/api/v1`。
- **例外**：健康检查在根路径 `/health/live`、`/health/ready`（容器健康检查用），另有别名 `/api/v1/health/ready`。
- 前端静态资源由同一服务在 `/` 提供，单页应用未命中路由时回退到 `apps/web/dist/index.html`；`/api/` 下的未命中路径返回 JSON 404。
- Socket.IO 路径：`/socket.io`。

### 1.2 成功响应 envelope

```json
{ "data": <任意>, "traceId": "<24 位十六进制>", "headSeq": 12, "nextCursor": "<base64url 或 null>" }
```

| 字段 | 说明 |
| --- | --- |
| `data` | 业务数据 |
| `traceId` | 追踪编号，同时出现在响应头 `x-trace-id` |
| `headSeq` | 仅画布相关接口返回，项目事件序号水位 |
| `nextCursor` | 仅分页列表返回；`null` 表示没有下一页 |

HTTP 状态：`200`（普通）、`201`（创建：项目 / 渠道 / 模型 / 上传文件）、`202`（任务已受理）、`304`（文件 ETag 命中）、`302`（飞书授权跳转）。

### 1.3 错误响应

```json
{
  "code": "CONFLICT",
  "message": "对象已被他人修改",
  "traceId": "a1b2c3d4e5f6a1b2c3d4e5f6",
  "fieldErrors": [ { "field": "capabilities", "message": "该协议适配器不支持 seed" } ],
  "currentRev": { "<对象ID>": 7 },
  "details": { "resetRequired": true, "headSeq": 42 }
}
```

| 字段 | 出现条件 |
| --- | --- |
| `code` | 必有，取值见下表 |
| `message` | 必有，面向用户的说明，应指向下一步操作 |
| `traceId` | 必有 |
| `fieldErrors` | 参数校验失败（422） |
| `currentRev` | 修订号冲突（409） |
| `details` | 补充结构化信息（`resetRequired`、`holderName`、`jobId` 等） |
| `retryAfter` | 限流（429），同时写入响应头 `retry-after` |

### 1.4 错误码与状态码

| code | HTTP | 含义 |
| --- | --- | --- |
| `BAD_REQUEST` | 400 | 请求不合法 |
| `UNAUTHORIZED` | 401 | 未登录或会话失效 |
| `FORBIDDEN` | 403 | 权限不足（含 CSRF 校验失败） |
| `NOT_FOUND` | 404 | 资源不存在**或对当前用户不可见** |
| `CONFLICT` | 409 | 版本冲突、状态冲突、重复提交、事件需重置 |
| `PAYLOAD_TOO_LARGE` | 413 | 上传超过 `MAX_UPLOAD_MIB` |
| `UNPROCESSABLE` | 422 | 参数或图规则不合法 |
| `LOCKED` | 423 | 节点被他人持锁编辑 |
| `RATE_LIMITED` | 429 | 超出每日配额 |
| `SERVICE_UNAVAILABLE` | 503 | 依赖不可用（如飞书未配置） |
| `INTERNAL` | 500 | 服务内部错误 |

计划书第 9 节提到的 `RESET_REQUIRED` **不在当前枚举中**：事件需重置时返回 409 + `CONFLICT` + `details.resetRequired = true`。

### 1.5 认证与 CSRF

- 会话 Cookie：`aiw_session`，`HttpOnly`、`SameSite=Lax`、生产 `Secure`。
- 写操作（POST / PATCH / PUT / DELETE）必须带请求头 `x-csrf-token`，值为 `GET /api/v1/me` 返回的 `csrfToken`。
- 若带 `Origin` 头，必须等于 `PUBLIC_ORIGIN`，否则 403。
- 读取接口只需有效会话。

### 1.6 分页与查询

- 列表默认 `limit = 30`，上限 `100`（`ListQuerySchema`）；项目列表另有自己的过滤 schema。
- 游标为 base64url 字符串，语义由各接口自定义（项目列表按偏移量，版本列表按版本号）。
- 时间一律 ISO 8601 带时区偏移。

---

## 2. 健康检查

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/health/live` | 无 | 存活探针。响应 `{ data: { ok: true, version } }` |
| GET | `/health/ready` | 无 | 就绪探针。检查数据库、迁移版本、图片卷（写入并删除探针文件、读取剩余空间）。全部通过返回 200，否则 503 |
| GET | `/api/v1/health/ready` | 无 | `/health/ready` 的别名，返回同样的 `data.checks` |

`data.checks` 结构：`{ database: { ok, detail? }, migrations: { ok, detail }, storage: { ok, detail } }`。

---

## 3. 认证与会话

| 方法 | 路径 | 鉴权 | 请求体 / 查询 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/auth/status` | 无 | — | `{ feishuConfigured, devMockEnabled, missing: string[], tenantHint }` |
| GET | `/api/v1/auth/feishu/start` | 无 | 查询 `?return=`（站内路径，默认 `/projects`） | 302 跳转飞书授权页；未配置时 503 并列出缺失项 |
| GET | `/api/v1/auth/feishu/callback` | 无 | 飞书回调 `?code=&state=`（或 `?error=`） | 302 跳回站内路径并设置会话 Cookie；失败时 302 到 `/login?error=&message=&traceId=` |
| POST | `/api/v1/auth/dev/login` | 无 | `{ openId: string(1–100), displayName?: string(≤80) }` | `{ userId, csrfToken }`；未开启模拟身份时 404 |
| POST | `/api/v1/auth/logout` | 登录 | — | `{ ok: true }`，撤销会话并断开该会话的 Socket 连接 |
| GET | `/api/v1/me` | 登录 | — | `{ user: { id, displayName, avatarUrl, platformRole, tenantKey, openId, accountTag, dailyImageLimit, disabledAt }, csrfToken, protocolVersion }` |

**模拟身份端点仅供开发与 CI**：生产模式下 `AIW_DEV_MOCK_AUTH=true` 会让服务直接拒绝启动。

---

## 4. 项目与成员

| 方法 | 路径 | 权限 | 请求体 / 查询 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/projects` | 登录 | 查询 `scope`（`recent\|mine\|shared\|trash\|all`，默认 `all`）、`q`（≤100）、`limit`（1–100，默认 30）、`cursor` | `ProjectSummary[]` + `nextCursor` |
| POST | `/api/v1/projects` | 登录 | `{ title: string(1–120) }` | 201 `{ id }` |
| GET | `/api/v1/projects/:id` | 成员 | — | `{ id, title, ownerId, headSeq, archivedAt, deletedAt }` |
| PATCH | `/api/v1/projects/:id` | 所有者 | `{ title?, coverVersionId?, archived?, favorite? }` | `{ id, headSeq }`；改标题 / 归档会写事件 |
| DELETE | `/api/v1/projects/:id` | 所有者 | — | `{ id, deleted: true }`；有活动任务时 409 |
| POST | `/api/v1/projects/:id/restore` | 所有者 | — | `{ id, restored: true }` |
| POST | `/api/v1/projects/:id/transfer` | 所有者 | `{ newOwnerId: uuid }` | `{ id, ownerId }`；新所有者不能与当前所有者相同 |
| GET | `/api/v1/projects/:id/members` | 成员 | — | `Member[]`（`userId, displayName, avatarUrl, accountTag, role, disabled`） |
| PUT | `/api/v1/projects/:id/members/:userId` | 所有者 | `{ role: 'viewer' \| 'editor' }` | `{ projectId, userId, role }` |
| DELETE | `/api/v1/projects/:id/members/:userId` | 所有者 | — | `{ projectId, userId, removed: true }`；同时清理该用户在该项目的租约并推送 `project.revoked` |
| GET | `/api/v1/directory` | 登录 | 查询 `?q=` | 已登录过的本企业成员（最多 30 条），字段：`userId, displayName, avatarUrl, accountTag` |
| POST | `/api/v1/projects/:id/opened` | 成员 | — | `{ ok: true }`，记录最近打开时间 |

**权限要点**：`PUT` / `DELETE` 成员时不能操作项目所有者；不能邀请未登录过的用户；不能把项目转给已停用账号。

---

## 5. 画布、事件与命令

| 方法 | 路径 | 权限 | 请求体 / 查询 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/projects/:id/snapshot` | 成员 | — | 一致性快照（同一 `REPEATABLE READ` 只读事务内读取）：`{ projectId, title, headSeq, nodes, edges, versions, jobs, role, archived, protocolVersion, statuses, leases }` |
| GET | `/api/v1/projects/:id/events` | 成员 | 查询 `?after=`（默认 0）、`?limit=`（默认 200，上限 500） | `{ events: ProjectEvent[], headSeq, resetRequired }`；需重置时 409 + `details.resetRequired` |
| GET | `/api/v1/projects/:id/receipts/:opId` | 成员 | — | `{ receipt: CommandResult \| null }`，用于确认「提交结果未知」的命令 |
| POST | `/api/v1/projects/:id/commands` | 编辑者 / 所有者 | `CommandEnvelope`（见 [节点注册规范](node-registry.md)） | `{ opId, seq, changes, headSeq, deduped, warnings? }` |
| GET | `/api/v1/projects/:id/leases` | 成员 | — | `Lease[]`（当前未过期的租约） |
| POST | `/api/v1/projects/:id/leases` | 编辑者 / 所有者 | `{ nodeIds: uuid[](1–300), tabId: string(1–100) }` | `{ leaseId, expiresAt, nodes }`；任一节点被他人占用则 423 |
| PATCH | `/api/v1/projects/:id/leases/:leaseId` | 持有者 | — | `{ expiresAt }`；租约已过期或被他人取得则 423 |
| DELETE | `/api/v1/projects/:id/leases/:leaseId` | 持有者 | — | `{ released: true }` |

**命令接口的常见错误**：

| 情况 | 响应 |
| --- | --- |
| 载荷不符合 schema / 未知字段 | 422 + `fieldErrors` |
| `projectId` 与路径不一致 | 422 |
| 查看者提交 | 403 |
| 项目在回收站 | 409「项目在回收站中，无法编辑」 |
| 项目已归档 | 409「项目已归档，处于只读状态」 |
| `expectedRevs` 不匹配 | 409 + `currentRev` |
| 同一 `opId` 载荷不同 | 409「同一 opId 的载荷与之前提交的不一致」 |
| 节点被他人持锁 | 423 + `details.holderName` / `expiresAt` |
| 边规则不合法 | 422 |

---

## 6. 文件

| 方法 | 路径 | 权限 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| POST | `/api/v1/projects/:id/files` | 编辑者 / 所有者 | `multipart/form-data`，单文件字段 | 201 `FileDTO`：`{ id, projectId, sha256, mime, bytes, width, height, variants: { work, preview, thumb }, state, createdAt }` |
| GET | `/api/v1/files/:id` | 成员 | 查询 `?variant=thumb\|preview\|original\|work`（默认 `preview`） | 二进制流，带 `ETag`、`Cache-Control: private, max-age=3600`、`X-Content-Type-Options: nosniff`；ETag 命中返回 304 |

**上传限制**：单文件 ≤ `MAX_UPLOAD_MIB`（默认 20 MiB），像素 ≤ 4000 万；仅接受 PNG / JPEG / WebP，拒绝动画、多页、SVG 与损坏文件。超限返回 413，格式问题返回 422。

**说明**：计划书第 9 节只列出 `thumb / preview / original`，当前实现额外支持 `variant=work`（去元数据的规范工作图）。

---

## 7. 版本与节点状态

| 方法 | 路径 | 权限 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/nodes/:id/versions` | 成员 | 查询 `?limit=`（1–100，默认 30）、`?cursor=` | `VersionDTO[]` + `nextCursor` |
| GET | `/api/v1/versions/:id` | 成员 | — | `VersionDTO` |
| GET | `/api/v1/projects/:id/statuses` | 成员 | — | `NodeStatus[]`（失效原因与签名） |

`VersionDTO`：

```json
{
  "id": "uuid", "nodeId": "uuid", "projectId": "uuid", "number": 3,
  "fileId": "uuid",
  "thumbUrl": "/api/v1/files/<fileId>?variant=thumb",
  "previewUrl": "/api/v1/files/<fileId>?variant=preview",
  "originalUrl": "/api/v1/files/<fileId>?variant=original",
  "width": 1024, "height": 1024, "bytes": 123456,
  "jobId": "uuid|null", "outputIndex": 0,
  "creatorId": "uuid|null", "creatorName": "张三|null",
  "configSnapshot": { "prompt": "…", "modelAlias": "…", "modelExternalId": "…",
                       "channelName": "…", "protocol": "openai-images",
                       "adapterVersion": "1.0.0", "modelRevisionId": "uuid" },
  "inputHash": "sha256-hex",
  "inputs": [ { "position": 0, "sourceVersionId": "uuid",
                 "sourceNodeId": "uuid", "originalMode": "follow" } ],
  "basedOnOldConfig": false,
  "createdAt": "2026-01-01T00:00:00.000Z"
}
```

`configSnapshot` 中的 `modelAlias` / `modelExternalId` / `channelName` 用于历史展示；**不包含密钥**。

---

## 8. 任务与模型目录

| 方法 | 路径 | 权限 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/settings/models` | 登录 | — | 已发布模型、地址和密钥配置状态，不返回已有密钥 |
| PUT | `/api/v1/settings/models` | 管理员或模拟登录环境的用户 | `SaveStudioModel` | `{ id }`，原子保存并启用 |
| POST | `/api/v1/settings/models/:id/check` | 同上 | — | `{ ok, message }`，不提交生图任务 |
| GET | `/api/v1/catalog` | 登录 | — | `{ revision, models: CatalogModel[] }`，只含已发布、启用且渠道启用的模型 |
| POST | `/api/v1/nodes/:id/jobs` | 编辑者 / 所有者 | `{ requestId: uuid, expectedContentRev: int≥0, expectedInputVersionIds?: uuid[](≤8), count?: int(1–4) }` | 202 `{ jobId, status: 'queued', deduped, headSeq }` |
| GET | `/api/v1/projects/:id/jobs` | 成员 | 查询 `?status=` | `JobDTO[]`（最多 100 条，按创建时间倒序） |
| GET | `/api/v1/jobs/:id` | 成员 | — | `JobDTO` |
| POST | `/api/v1/jobs/:id/cancel` | 编辑者（仅自己）/ 所有者 | — | `{ status, message }` |

**提交生成的常见错误**：

| 情况 | 响应 |
| --- | --- |
| 节点不是生图节点 / 已删除 | 422 / 404 |
| `expectedContentRev` 不匹配 | 409 + `currentRev` |
| `expectedInputVersionIds` 与实际输入不一致 | 409 + `details.expected` / `details.actual` |
| 上游链未完成 / 配置无效 / 缺输入 | 409 + `details.kind`、`details.earliestPendingNodeId` |
| 模型未发布 / 已停用 / 渠道停用 | 422 / 409 |
| 该节点已有活动任务（含 `unknown`） | 409 + `details.jobId` / `details.status` |
| 超出每日配额 | 429 |
| 同一 `requestId` 重复提交 | 202，返回同一任务且 `deduped: true` |

**取消语义**：`queued`（或尚未外发的 `claimed`）会真正取消并释放预留；`dispatching` / `running` / `persisting` 只记录取消请求，返回「已提交，无法保证停止或退款」；`unknown` 返回 409，需管理员处理。

`JobDTO` 关键字段：`status`、`attempt`、`errorCategory`（`auth` / `invalidParams` / `contentRejected` / `rateLimited` / `timeout` / `upstreamError` / `noImage` / `storage` / `canceled` / `unknown`）、`errorMessage`、`warnings`、`resultVersionIds`、`upstreamId`、`usage: { images, estimatedAmount, reportedAmount, currency, source }`、`cancelRequested`、`startedAt` / `finishedAt`。

`usage.source` 为 `unknown` 表示**费用未知**，界面必须单列显示，不得按 0 处理。

---

## 9. 管理后台

全部接口要求 `platformRole === 'admin'`，否则 403。写操作同样需要 CSRF 令牌。

### 9.1 渠道

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/v1/admin/channels` | — | `AdminChannel[]`（**不含密钥**，只有 `secretConfigured` / `secretUpdatedAt`） |
| POST | `/api/v1/admin/channels` | `{ name(1–80), protocol, baseUrl(1–300), limits?: { timeoutMs?, concurrency?, requestsPerMinute? } }` | 201 `AdminChannel` |
| PATCH | `/api/v1/admin/channels/:id` | `{ name?, baseUrl?, enabled?, limits? }` | `AdminChannel`；**`baseUrl` 变更会生成新修订并删除旧凭据** |
| POST | `/api/v1/admin/channels/:id/secret` | `{ secret: string(1–2000) }` | `{ ok: true }`；只写不读 |
| POST | `/api/v1/admin/channels/:id/check` | — | `{ ok, message }`；**不计费**，只验证地址与鉴权，结果写入 `channels.last_check_*` |

`AdminChannel`：`{ id, name, protocol, baseUrl, enabled, limits: { timeoutMs, concurrency, requestsPerMinute }, secretConfigured, secretUpdatedAt, lastCheckAt, lastCheckOk, lastCheckMessage, revision, createdAt, updatedAt }`。

`limits` 默认：`timeoutMs = 180000`（上限 600000）、`concurrency = 2`（上限 16）、`requestsPerMinute = 30`（上限 600）。

### 9.2 模型

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/v1/admin/models` | — | `AdminModel[]`（含 `referenced` 标记） |
| POST | `/api/v1/admin/models` | `{ channelId, alias(1–80), externalId(1–160), capabilities, defaults?, price?, sort? }` | 201 `{ id }` |
| PATCH | `/api/v1/admin/models/:id` | `{ alias?, externalId?, enabled?, capabilities?, defaults?, price?, sort? }` | `{ ok: true }`；改动会生成**新修订**，发布前不影响线上目录 |
| POST | `/api/v1/admin/models/:id/test` | `{ prompt(1–2000), imageFileId?, paidConfirmed? }` | `{ ok, paid, message, width?, height?, durationMs }` |
| POST | `/api/v1/admin/models/:id/publish` | — | `{ revisionId }`；把当前修订设为已发布并广播 `catalog.changed` |

- `capabilities` 必须落在适配器 `limits()` 范围内，否则 422 并逐条说明。
- `paidConfirmed = false` → 执行**不计费**的配置检查；`true` → 真实试生成，**可能产生费用**，结果写入 `model_test_runs`。
- `price`：`{ amount: string, currency: string(3–8), unit: 'image' \| 'request' }`。
- 被引用的模型不能硬删（当前也没有删除端点）。

### 9.3 成员

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/v1/admin/users` | — | `AdminUser[]` |
| PATCH | `/api/v1/admin/users/:id` | `{ platformRole?: 'member'\|'admin', disabled?: boolean, dailyImageLimit?: int(0–10000)\|null }` | `{ ok: true }` |

约束：

- 不能停用或降级**最后一个**管理员（422）。
- 停用前必须先转移其拥有的项目（422）。
- 停用会**立即撤销全部会话**、删除其节点租约，并写审计。
- `dailyImageLimit = null` 表示不限；设为 0 表示完全禁止生成。

### 9.4 任务、用量与审计

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/v1/admin/jobs` | 查询 `?status=&userId=&projectId=&limit=`（上限 200，默认 50） | `JobDTO[]` |
| POST | `/api/v1/admin/jobs/:id/resolve` | `{ action: 'markFailed'\|'abandon'\|'markSucceeded', reason: string(3–500), versionIds?: uuid[] }` | `{ status }`；**必须写明依据并记审计** |
| GET | `/api/v1/admin/usage` | 查询 `?from=&to=&channelId=&userId=` | 汇总行：`{ userId, userName, projectId, channelId, channelName, modelAlias, status, jobs, requestedImages, succeededImages, estimatedAmount, reportedAmount, unknownAmountJobs, currency }` |
| GET | `/api/v1/admin/audit` | 查询 `?limit=`（上限 200，默认 50） | `AuditEntry[]` |
| GET | `/api/v1/admin/health` | — | `AdminHealth` |

`AdminHealth`：

```json
{
  "appVersion": "1.0.0",
  "migrationVersion": "0003_model_revision_alias.sql",
  "queueLength": 0,
  "oldestQueuedAgeSec": null,
  "workerHeartbeatAt": "2026-01-01T00:00:00.000Z",
  "workerAlive": true,
  "dataVolumeFreeBytes": 123456789,
  "dataVolumeTotalBytes": 1234567890,
  "diskWarning": "ok",
  "lastBackupAt": null,
  "uploadsPaused": false,
  "activeJobs": 0
}
```

- `diskWarning`：剩余 < 15% 为 `low`，< 5% 为 `critical`；`critical` 时 `uploadsPaused = true`（暂停新上传与生成，保留读取与管理）。
- `workerAlive`：最近心跳在 45 秒内。
- `lastBackupAt` 读自 `system_state` 的 `lastBackup` 键；**当前实现没有任何代码写入该键**，因此该字段始终为 `null`（见差异表）。
- `unknownAmountJobs`：费用未知的任务数，报表必须单列，不得按 0 计入总额。

---

## 10. Socket 事件

见 [事件协议](events.md) 第 2 节。事件名（`packages/contracts/src/socket.ts`）：

- 客户端 → 服务端：`project.join`、`project.leave`、`presence.update`、`drag.preview`
- 服务端 → 客户端：`project.joined`、`project.event`、`presence.changed`、`lease.changed`、`project.revoked`、`catalog.changed`、`sync.head`

---

## 11. 当前实现与计划书要求的差异

| 项 | 计划书第 9 节 | 当前实现 | 影响 |
| --- | --- | --- | --- |
| 重置错误码 | `RESET_REQUIRED` | 409 + `CONFLICT` + `details.resetRequired` | 外部调用方需读 `details` |
| 成员单个查询 | `GET /projects/:id/members/:userId` | 无该路由 | 前端当前不需要，无影响 |
| 文件规格 | `thumb / preview / original` | 另有 `work` | 多一个受权规格 |
| 事件分页 | 列表默认 30、上限 100 | 事件接口默认 200、上限 500 | 仅影响补拉批量 |
| 「所有产生副作用的请求支持幂等键」 | 全面支持 | 命令用 `opId`、任务用 `requestId`；其它写接口**无幂等键** | 重复提交项目改名 / 成员变更会重复执行（幂等但非去重） |
| 「临时文件必须属于当前项目和上传者且未过期」 | — | `files` 表校验项目归属与 `state`，**未校验上传者** | 同项目成员可复用他人上传的文件（不影响安全边界） |
| 「测试任务放管理员私有测试项目」 | 独立项目 | `model_test_runs` 单独记录，不入 `jobs` 表 | 不污染任务队列与用量统计 |
| OpenAPI 机器可读文件 | 由契约生成 | 仓库中**没有** OpenAPI 文件，只有本清单 | 需自行从 Zod schema 导出 |
