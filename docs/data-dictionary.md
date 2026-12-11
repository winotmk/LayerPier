# 数据字典

按迁移文件逐表说明关键列与约束。来源：`packages/db/migrations/*.sql`（迁移文件是唯一权威，运行时全部使用裸 SQL 访问；`packages/db/src/schema.ts` 仅提供 Drizzle 类型，且**未覆盖** 0002 / 0003 新增列，见文末差异说明）。

通用约定：

- 主键统一 UUID（`gen_random_uuid()`，依赖 `pgcrypto` 扩展）。
- 时间统一 `timestamptz`，数据库连接固定 `timezone=UTC`（`packages/db/src/client.ts` 的 `options: '-c timezone=UTC'`），界面按 `APP_TIMEZONE` 呈现。
- 金额使用 `numeric(18,6)` + 独立 `currency` 列，不同币种不混算。
- 「项目内引用必须同项目」通过**复合外键**保证，而不是应用层校验。
- 所有迁移均可从空库重放。

---

## 0001_init.sql

### users — 平台账号

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | 账号 ID |
| `tenant_key` | text NOT NULL | 飞书企业标识 |
| `app_id` | text NOT NULL | 飞书应用标识 |
| `open_id` | text NOT NULL | 用户在应用下的唯一标识 |
| `display_name` | text NOT NULL | 显示名 |
| `avatar_url` | text | 头像地址 |
| `account_tag` | text NOT NULL | 账号短标识（`open_id` 末 6 位），用于同名消歧 |
| `platform_role` | text NOT NULL DEFAULT 'member' | `CHECK (platform_role in ('member','admin'))` |
| `daily_image_limit` | integer NULL | 每人每日生成张数上限；NULL 表示不限 |
| `disabled_at` | timestamptz NULL | 停用时间；非空即停用 |
| `last_login_at` | timestamptz | 最近登录时间 |
| `created_at` / `updated_at` | timestamptz NOT NULL DEFAULT now() | |

**约束**：`UNIQUE (tenant_key, app_id, open_id)` —— 身份组合唯一。登录按此组合 upsert，不使用姓名或邮箱合并用户。

### sessions — 本站会话

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `user_id` | uuid NOT NULL | `REFERENCES users(id) ON DELETE CASCADE` |
| `digest` | text NOT NULL **UNIQUE** | 会话令牌的 SHA-256 摘要，原文不落库 |
| `csrf_token` | text NOT NULL | 写请求校验用 |
| `user_agent` | text | 登录时记录 |
| `expires_at` | timestamptz NOT NULL | 空闲到期（滑动续期，8 小时） |
| `absolute_expires_at` | timestamptz NOT NULL | 绝对到期（24 小时，不可延长） |
| `revoked_at` | timestamptz NULL | 主动注销 / 账号停用时写入 |
| `last_seen_at` | timestamptz NOT NULL DEFAULT now() | |

**索引**：`sessions_user_idx (user_id)`。

### oauth_states — 飞书授权一次性 state

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `state_digest` | text NOT NULL **UNIQUE** | 高熵 state 的摘要 |
| `binding` | text NOT NULL | 浏览器绑定值 = `digest(ip|user-agent)` |
| `return_path` | text NOT NULL DEFAULT '/projects' | 站内返回路径，只允许以 `/` 开头且不以 `//` 开头 |
| `code_verifier` | text | PKCE 校验串 |
| `expires_at` | timestamptz NOT NULL | 5 分钟有效期 |
| `used_at` | timestamptz NULL | 原子消费标记 |

**索引**：`oauth_states_expires_idx (expires_at)`。消费语句用 `update ... where used_at is null and expires_at > now() returning ...` 保证一次性。

### projects — 项目

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `owner_id` | uuid NOT NULL | `REFERENCES users(id)`（无级联删除） |
| `title` | text NOT NULL | 项目名 |
| `head_seq` | bigint NOT NULL DEFAULT 0 | 事件序号水位，**唯一的所有者判据之外的全局序号源** |
| `cover_version_id` | uuid NULL | 封面版本（无外键约束，由应用层校验必须属于本项目） |
| `archived_at` | timestamptz NULL | 归档后项目只读 |
| `deleted_at` | timestamptz NULL | 软删除（回收站） |
| `created_at` / `updated_at` | timestamptz NOT NULL DEFAULT now() | |

**索引**：`projects_owner_idx (owner_id)`、`projects_deleted_idx (deleted_at)`。

### project_members — 项目成员

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `project_id` | uuid NOT NULL | `REFERENCES projects(id) ON DELETE CASCADE` |
| `user_id` | uuid NOT NULL | `REFERENCES users(id) ON DELETE CASCADE` |
| `role` | text NOT NULL | `CHECK (role in ('viewer','editor'))` |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

**主键**：`(project_id, user_id)` —— 成员组合唯一。**所有者不存这张表**，唯一所有者在 `projects.owner_id`；转移所有权时新所有者从成员表移除、原所有者降为 `editor`（`apps/server/src/services/projects.ts`）。

### user_project_prefs — 用户级项目偏好

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `user_id` | uuid NOT NULL | `REFERENCES users(id) ON DELETE CASCADE` |
| `project_id` | uuid NOT NULL | `REFERENCES projects(id) ON DELETE CASCADE` |
| `favorite` | boolean NOT NULL DEFAULT false | 收藏 |
| `last_opened_at` | timestamptz NULL | 最近打开时间 |

**主键**：`(user_id, project_id)` —— 每人每项目唯一。

### channels / channel_revisions — 供应商渠道与不可变修订

`channels`：

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `name` | text NOT NULL | 渠道名 |
| `enabled` | boolean NOT NULL DEFAULT true | 停用阻止排队任务继续外发 |
| `current_revision` | integer NOT NULL DEFAULT 1 | 当前生效的修订号 |
| `created_at` / `updated_at` | timestamptz NOT NULL DEFAULT now() | |

`channel_revisions`：

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `channel_id` | uuid NOT NULL | `REFERENCES channels(id) ON DELETE CASCADE` |
| `revision` | integer NOT NULL | 修订号 |
| `protocol` | text NOT NULL | `CHECK (protocol in ('openai-images','gemini','mock'))` |
| `base_url` | text NOT NULL DEFAULT '' | 服务地址 |
| `limits` | jsonb NOT NULL DEFAULT '{}' | `{ timeoutMs, concurrency, requestsPerMinute }` |
| `created_by` | uuid | `REFERENCES users(id)` |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

**约束**：`UNIQUE (channel_id, revision)` —— 修订不可变且唯一。**地址变更会新建修订并删除旧凭据**，因此旧密钥不会自动发往新目标。

### secrets — 渠道密钥（只写不读）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `channel_id` | uuid NOT NULL **UNIQUE** | `REFERENCES channels(id) ON DELETE CASCADE`，一个渠道一份密钥 |
| `key_id` | text NOT NULL | 主密钥标识，作为 AES-256-GCM 的 AAD |
| `ciphertext` | bytea NOT NULL | 密文 |
| `nonce` | bytea NOT NULL | 12 字节随机 nonce |
| `tag` | bytea NOT NULL | GCM 认证标签 |
| `updated_at` / `created_at` | timestamptz | |

### models / model_revisions — 模型与不可变配置修订

`models`：

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `channel_id` | uuid NOT NULL | `REFERENCES channels(id) ON DELETE CASCADE` |
| `alias` | text NOT NULL | 业务别名（用户可见） |
| `enabled` | boolean NOT NULL DEFAULT true | 停用后从新建列表移除 |
| `published` | boolean NOT NULL DEFAULT false | 是否已发布 |
| `sort` | integer NOT NULL DEFAULT 100 | 排序 |
| `current_revision` | uuid NULL | 指向 `model_revisions.id`（无外键约束，由应用层保证） |
| `created_at` / `updated_at` | timestamptz | |

`model_revisions`：

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `model_id` | uuid NOT NULL | `REFERENCES models(id) ON DELETE CASCADE` |
| `revision` | integer NOT NULL | 修订号 |
| `external_id` | text NOT NULL | 上游真实模型 ID |
| `capabilities` | jsonb NOT NULL | 能力集（见 `ModelCapabilitiesSchema`） |
| `defaults` | jsonb NOT NULL DEFAULT '{}' | 默认参数 |
| `price` | jsonb NULL | `{ amount, currency, unit }` |
| `adapter_version` | text NOT NULL DEFAULT '1.0.0' | 适配器版本，写入版本快照 |
| `created_by` | uuid | `REFERENCES users(id)` |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

**约束**：`UNIQUE (model_id, revision)` —— 引用过的修订保留，不允许硬删被引用配置。**计费字段（price）不参与结果失效签名**。

### nodes — 画布节点

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `project_id` | uuid NOT NULL | `REFERENCES projects(id) ON DELETE CASCADE` |
| `type` | text NOT NULL | `CHECK (type in ('asset','generate','note'))` |
| `name` | text NOT NULL | |
| `x` / `y` | double precision NOT NULL DEFAULT 0 | 画布坐标 |
| `params` | jsonb NOT NULL DEFAULT '{}' | 按类型校验：`generate` 用 `GenerateParamsSchema`，`note` 用 `{text}`，`asset` 为空对象 |
| `model_id` | uuid | `REFERENCES models(id)` |
| `current_version_id` | uuid NULL | 当前版本（延迟外键，见下） |
| `content_rev` | integer NOT NULL DEFAULT 0 | 内容修订号（参数 / 名称 / 模型 / 入边 / 当前版本选择） |
| `layout_rev` | integer NOT NULL DEFAULT 0 | 布局修订号（坐标） |
| `output_rev` | integer NOT NULL DEFAULT 0 | 产物修订号（`current_version_id` 变更） |
| `next_version` | integer NOT NULL DEFAULT 1 | 下一个版本号 |
| `deleted_at` | timestamptz NULL | 软删除 |
| `created_at` / `updated_at` | timestamptz | |

**约束**：`UNIQUE (project_id, id)` —— 供复合外键引用，保证「项目内引用」。

**索引**：`nodes_project_active_idx ON nodes (project_id) WHERE deleted_at IS NULL`。

### files — 图片文件元数据

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `project_id` | uuid NOT NULL | `REFERENCES projects(id) ON DELETE CASCADE` |
| `sha256` | text NOT NULL | 原图摘要 |
| `storage_key` | text NOT NULL | 原图存储路径（由服务生成，禁止客户端指定） |
| `mime` | text NOT NULL | |
| `bytes` | bigint NOT NULL | 原图字节数 |
| `width` / `height` | integer NOT NULL | |
| `variants` | jsonb NOT NULL | `{ work, preview, thumb }` 各含 `key` / `width` / `height` |
| `state` | text NOT NULL DEFAULT 'staged' | `CHECK (state in ('staged','ready','orphaned'))` |
| `uploader_id` | uuid | `REFERENCES users(id)` |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

**约束**：`UNIQUE (project_id, sha256)` —— 项目内摘要去重。

### versions — 不可变版本记录

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `node_id` | uuid NOT NULL | 所属节点 |
| `project_id` | uuid NOT NULL | |
| `number` | integer NOT NULL | 节点内递增版本号 |
| `file_id` | uuid NOT NULL | `REFERENCES files(id)` |
| `job_id` | uuid NULL | 来源任务（上传产生时为空） |
| `output_index` | integer NULL | 一次生成多张时的输出序号 |
| `creator_id` | uuid | `REFERENCES users(id)` |
| `config_snapshot` | jsonb NULL | 规范化参数 + 模型别名 / 外部 ID / 渠道 / 协议 / 适配器版本 / 模型修订 ID |
| `input_hash` | text NULL | 生成时的输入签名 |
| `based_on_old_config` | boolean NOT NULL DEFAULT false | 结果晚到，未抢占当前指针 |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

**约束**：

- `UNIQUE (node_id, number)` —— 节点 + 编号唯一。
- `UNIQUE (node_id, id)` —— 供 `nodes.current_version_id` 与 `edges.pinned_version_id` 的复合外键引用。
- `FOREIGN KEY (project_id, node_id) REFERENCES nodes(project_id, id) ON DELETE CASCADE` —— 版本与节点必须同项目。
- 部分唯一索引 `versions_job_output_idx ON versions (job_id, output_index) WHERE job_id IS NOT NULL` —— 同一任务的同一输出序号只入库一次。

**索引**：`versions_node_idx ON versions (node_id, number DESC)`。

### version_inputs — 版本输入引用

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `version_id` | uuid NOT NULL | `REFERENCES versions(id) ON DELETE CASCADE` |
| `position` | integer NOT NULL | 槽位顺序，与实际发给模型的顺序一致 |
| `source_version_id` | uuid NOT NULL | `REFERENCES versions(id)` —— **无级联删除**，历史来源禁止被级联删掉 |
| `original_mode` | text NOT NULL DEFAULT 'follow' | `CHECK (original_mode in ('follow','pinned'))`，记录生成当时的引用模式 |

**主键**：`(version_id, position)` —— 顺序唯一。**索引**：`version_inputs_source_idx (source_version_id)`。

### edges — 连线

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `project_id` | uuid NOT NULL | `REFERENCES projects(id) ON DELETE CASCADE` |
| `source_id` | uuid NOT NULL | 图片来源节点 |
| `target_id` | uuid NOT NULL | 生图节点 |
| `position` | integer NOT NULL | 目标节点上的输入槽位 |
| `mode` | text NOT NULL DEFAULT 'follow' | `CHECK (mode in ('follow','pinned'))` |
| `pinned_version_id` | uuid NULL | 固定引用时指向来源节点的版本（延迟外键） |
| `rev` | integer NOT NULL DEFAULT 1 | 连线修订号，用于 `expectedRevs` 冲突检查 |
| `deleted_at` | timestamptz NULL | 软删除 |
| `created_at` / `updated_at` | timestamptz | |

**复合外键（保证同项目）**：

```sql
foreign key (project_id, source_id) references nodes(project_id, id) on delete cascade
foreign key (project_id, target_id) references nodes(project_id, id) on delete cascade
```

**部分唯一索引**：`edges_active_position_idx ON edges (target_id, position) WHERE deleted_at IS NULL` —— 活动边的「目标 + 位置」唯一，即同一输入位置不能冲突。

**索引**：`edges_project_idx (project_id)`、`edges_source_idx (source_id) WHERE deleted_at IS NULL`。

### node_leases — 节点编辑锁

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `node_id` | uuid **PK** | `REFERENCES nodes(id) ON DELETE CASCADE` —— 每节点唯一租约 |
| `project_id` | uuid NOT NULL | `REFERENCES projects(id) ON DELETE CASCADE` |
| `user_id` | uuid NOT NULL | `REFERENCES users(id) ON DELETE CASCADE` |
| `tab_id` | text NOT NULL | 浏览器标签页标识 |
| `lease_id` | uuid NOT NULL **UNIQUE** | 一次批量获取共享同一个 leaseId |
| `expires_at` | timestamptz NOT NULL | 到期时间（30 秒） |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

**索引**：`node_leases_project_idx (project_id)`。获取逻辑用 `insert ... on conflict (node_id) do update ... where expires_at <= now() or (同用户同 tab)`，过期租约可被原子替换。

### jobs — 任务（同时是持久队列）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `project_id` | uuid NOT NULL | `REFERENCES projects(id) ON DELETE CASCADE` |
| `node_id` | uuid NOT NULL | `REFERENCES nodes(id) ON DELETE CASCADE` |
| `user_id` | uuid NOT NULL | `REFERENCES users(id)` |
| `request_id` | uuid NOT NULL | 客户端生成的幂等键 |
| `status` | text NOT NULL | `CHECK (status in ('queued','claimed','dispatching','running','persisting','succeeded','partial','failed','canceled','unknown','abandoned'))` |
| `snapshot` | jsonb NOT NULL DEFAULT '{}' | 冻结的生成上下文：参数、模型别名 / 外部 ID / 修订、渠道、协议、适配器版本、输入版本 ID 与模式、`contentRev` / `outputRev`、日界 |
| `output_rev` | integer NOT NULL DEFAULT 0 | 提交时的 `nodes.output_rev` 快照 |
| `attempt` | integer NOT NULL DEFAULT 0 | 执行凭据，递增；最终事务据此校验 |
| `lease_until` | timestamptz | 任务租约（60 秒，每 15 秒续期） |
| `next_run_at` | timestamptz NOT NULL DEFAULT now() | 队列到期时间（重试退避写这里） |
| `upstream_id` | text | 上游请求编号 |
| `upstream_idempotency_key` | text | 稳定上游幂等标识，形如 `<jobId>:<attempt>` |
| `error_code` | text | 错误分类（`auth` / `invalidParams` / `contentRejected` / `rateLimited` / `timeout` / `upstreamError` / `noImage` / `storage` / `canceled` / `unknown`） |
| `error_message` | text | 面向用户的错误说明 |
| `warnings` | jsonb NOT NULL DEFAULT '[]' | 警告数组 |
| `cancel_requested` | boolean NOT NULL DEFAULT false | 已提交后的取消请求 |
| `model_revision_id` | uuid | `REFERENCES model_revisions(id)` |
| `channel_id` | uuid | `REFERENCES channels(id)` |
| `requested_count` | integer NOT NULL DEFAULT 1 | 请求张数 |
| `estimated_amount` | numeric(18,6) | 预估金额 |
| `reported_amount` | numeric(18,6) | 供应商实报金额 |
| `currency` | text | 币种 |
| `usage_source` | text | `CHECK (usage_source in ('estimate','reported','unknown'))` |
| `dispatched_at` | timestamptz | 外发时刻；为空表示**确定未外发**，可安全重试 |
| `staged_results` | jsonb | 已落盘的暂存结果，Worker 崩溃后可从此继续，**不重新外发** |
| `created_at` / `started_at` / `finished_at` | timestamptz | |

**约束与索引**：

- `UNIQUE (user_id, request_id)` —— 同一用户同一 requestId 只产生一个任务（请求重发返回同一任务）。
- 部分唯一索引 `jobs_active_node_idx ON jobs (node_id) WHERE status IN ('queued','claimed','dispatching','running','persisting','unknown')` —— 同一节点最多一个活动任务（含 `unknown`，防止重复付费）。
- `jobs_queue_idx (status, next_run_at)` —— 队列领取。
- `jobs_project_idx (project_id, created_at DESC)` —— 项目任务列表。
- `jobs_lease_idx (status, lease_until)` —— 失联任务恢复扫描。

### job_inputs — 任务冻结的输入

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `job_id` | uuid NOT NULL | `REFERENCES jobs(id) ON DELETE CASCADE` |
| `position` | integer NOT NULL | 槽位顺序 |
| `version_id` | uuid NOT NULL | `REFERENCES versions(id)` |

**主键**：`(job_id, position)`。

### quota_daily — 每日配额

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `user_id` | uuid NOT NULL | `REFERENCES users(id) ON DELETE CASCADE` |
| `day` | date NOT NULL | 按 `APP_TIMEZONE` 计算的日界 |
| `reserved` | integer NOT NULL DEFAULT 0 | 已预留未结算 |
| `settled` | integer NOT NULL DEFAULT 0 | 已结算 |

**主键**：`(user_id, day)`。限额判定：`reserved + settled > daily_image_limit` → 429。`daily_image_limit` 为 NULL 时不限制。

### usage_ledger — 用量流水

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `job_id` | uuid NOT NULL | `REFERENCES jobs(id) ON DELETE CASCADE` |
| `kind` | text NOT NULL | `CHECK (kind in ('reserve','settle','release'))` |
| `amount` | numeric(18,6) | 金额；未知时为 NULL（不记零） |
| `currency` | text | |
| `units` | integer NOT NULL DEFAULT 0 | 张数 |
| `source` | text NOT NULL DEFAULT 'estimate' | `estimate` / `reported` / `unknown` |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

**约束**：`UNIQUE (job_id, kind)` —— 结算事件幂等，重复写入不会双记。

### project_events — 项目事件日志

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | bigserial PK | 广播补发用的全局递增游标 |
| `project_id` | uuid NOT NULL | `REFERENCES projects(id) ON DELETE CASCADE` |
| `seq` | bigint NOT NULL | 项目内事件序号 |
| `op_id` | uuid | 来源命令的 opId（系统写入的事件为 NULL） |
| `actor_id` | uuid | `REFERENCES users(id)` |
| `kind` | text NOT NULL | 事件类型（见 [事件协议](events.md)） |
| `payload` | jsonb NOT NULL DEFAULT '{}' | 载荷，不内嵌图片与凭据 |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

**约束与索引**：

- `UNIQUE (project_id, seq)` —— 项目内序号唯一且连续。
- `project_events_project_seq_idx (project_id, seq)` —— 补拉。
- `project_events_created_idx (created_at)` —— 清理任务用。

### command_receipts — 命令回执（幂等）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `actor_id` | uuid NOT NULL | `REFERENCES users(id) ON DELETE CASCADE` |
| `op_id` | uuid NOT NULL | 客户端稳定 opId |
| `project_id` | uuid NOT NULL | `REFERENCES projects(id) ON DELETE CASCADE` |
| `payload_hash` | text NOT NULL | `digest(type + payload + expectedRevs)` |
| `result` | jsonb NOT NULL | 首次执行结果，重复提交原样返回 |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

**主键**：`(actor_id, op_id)`。同一 opId 载荷不同 → 409 冲突。**索引**：`command_receipts_created_idx (created_at)`。

### audit_logs — 审计（仅追加）

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `actor_id` | uuid | `REFERENCES users(id)`，CLI 操作为 NULL |
| `action` | text NOT NULL | 如 `channel.create`、`model.publish`、`user.update`、`job.resolve`、`admin.promote` |
| `resource_type` | text NOT NULL | |
| `resource_id` | text | |
| `redacted_diff` | jsonb NOT NULL DEFAULT '{}' | 脱敏差异（不含密钥原文） |
| `trace_id` | text | |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

**索引**：`audit_logs_created_idx (created_at DESC)`。

### worker_heartbeats — Worker 心跳

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `worker_id` | text PK | 形如 `worker-<pid>-<rand>` |
| `beat_at` | timestamptz NOT NULL DEFAULT now() | 每 10 秒写一次 |
| `info` | jsonb NOT NULL DEFAULT '{}' | `{ inFlight, concurrency }` |

### system_state — 系统级键值

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `key` | text PK | 预留给 `lastBackup` 等运维标记 |
| `value` | jsonb NOT NULL DEFAULT '{}' | |
| `updated_at` | timestamptz NOT NULL DEFAULT now() | |

**当前实现**：`GET /api/v1/admin/health` 读取 `key = 'lastBackup'`，但**没有任何代码写入该键**，因此后台「最近备份」始终为空（差异见文末）。

### model_test_runs — 模型测试记录

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | |
| `model_id` | uuid NOT NULL | `REFERENCES models(id) ON DELETE CASCADE` |
| `actor_id` | uuid | `REFERENCES users(id)` |
| `prompt` | text NOT NULL | 测试提示词 |
| `paid` | boolean NOT NULL DEFAULT false | 是否为真实计费试生成 |
| `ok` | boolean NOT NULL DEFAULT false | |
| `duration_ms` | integer | |
| `width` / `height` | integer | 返回尺寸 |
| `error_category` | text | |
| `message` | text | |
| `request_digest` | text | 上游请求编号摘要 |
| `file_id` | uuid | `REFERENCES files(id)` |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |

### schema_migrations — 迁移版本

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `version` | text PK | 迁移文件名，如 `0001_init.sql` |
| `applied_at` | timestamptz NOT NULL DEFAULT now() | |

---

## 0002_channel_checks.sql

在 `channels` 上追加三列，用于记录最近一次渠道连通性检查结果：

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `last_check_at` | timestamptz NULL | 检查时间 |
| `last_check_ok` | boolean NULL | 检查是否通过 |
| `last_check_message` | text NULL | 结果说明（如「鉴权与地址可用」） |

写入点：`POST /api/v1/admin/channels/:id/check`（`apps/server/src/services/admin.ts` 的 `checkChannel`）。该检查**不计费**，只验证地址可达与鉴权可用。

---

## 0003_model_revision_alias.sql

在 `model_revisions` 上追加 `alias text`，并把既有修订的别名从 `models.alias` 回填：

```sql
alter table model_revisions add column if not exists alias text;
update model_revisions mr set alias = m.alias from models m where mr.model_id = m.id and mr.alias is null;
```

**目的**：业务别名下沉到**修订**。修改模型会生成新的不可变修订，发布前线上目录仍使用旧的修订与别名；发布（`POST /admin/models/:id/publish`）才把 `models.current_revision` 指向新修订。目录查询用 `coalesce(mr.alias, m.alias)`（`apps/server/src/services/catalog.ts` 的 `MODEL_SELECT`）。

---

## 特殊约束汇总

### 复合外键

| 约束 | 作用 |
| --- | --- |
| `versions(project_id, node_id) → nodes(project_id, id)` | 版本与节点必须同项目；节点删除时级联删除版本 |
| `edges(project_id, source_id) → nodes(project_id, id)` | 连线来源必须同项目 |
| `edges(project_id, target_id) → nodes(project_id, id)` | 连线目标必须同项目 |

配套的 `UNIQUE (project_id, id)`（nodes）、`UNIQUE (node_id, id)`（versions）是复合外键被 PostgreSQL 接受的前提。

### 部分唯一索引

| 索引 | 条件 | 保证 |
| --- | --- | --- |
| `nodes_project_active_idx` | `deleted_at IS NULL` | 未删除节点的按项目查询 |
| `versions_job_output_idx` | `job_id IS NOT NULL` | 一个任务的每个输出序号只入库一次 |
| `edges_active_position_idx` | `deleted_at IS NULL` | 活动边在目标节点上的位置唯一（同一输入槽位不冲突） |
| `edges_source_idx` | `deleted_at IS NULL` | 按来源查找活动边 |
| `jobs_active_node_idx` | `status IN ('queued','claimed','dispatching','running','persisting','unknown')` | 同一节点最多一个活动任务 |

### 延迟约束（DEFERRABLE INITIALLY DEFERRED）

两条约束必须延迟到事务提交时校验，因为存在**循环引用**：节点要指向自己的当前版本，而版本又要指向节点。

```sql
-- 当前版本必须属于本节点
alter table nodes add constraint nodes_current_version_fk
  foreign key (id, current_version_id) references versions(node_id, id)
  deferrable initially deferred;

-- 固定引用必须属于来源节点
alter table edges add constraint edges_pinned_version_fk
  foreign key (source_id, pinned_version_id) references versions(node_id, id)
  deferrable initially deferred;
```

含义：

- `nodes.current_version_id` 只能取**本节点**的版本（用 `nodes.id` + `versions.node_id` 配对）。
- `edges.pinned_version_id` 只能取**来源节点**的版本（用 `edges.source_id` + `versions.node_id` 配对）。
- 校验推迟到提交时，因此「先插入版本再更新节点指针」这种顺序合法；若提交时仍不满足，事务整体失败。

### 其它跨表规则（应用层保证，非数据库约束）

| 规则 | 实现位置 |
| --- | --- |
| `projects.cover_version_id` 必须属于本项目 | `apps/server/src/services/projects.ts` 的 `patchProject` |
| `models.current_revision` 必须属于本模型 | `publishModel` / `patchModel` |
| `versions.job_id` 对应的任务必须属于同一项目与节点 | `apps/worker/src/index.ts` 的 `commitResults` |
| 边不得自连、不得成环、来源必须是图片节点、目标必须是生图节点 | `packages/domain/src/graph.ts` 的 `validateConnect`（事务内再校验一次） |
| 同一来源的同一版本不能重复连到同一目标 | `validateConnect` |

---

## 当前实现与计划书要求的差异

| 项 | 计划书要求 | 当前实现 | 影响 |
| --- | --- | --- | --- |
| 审计保留 | 仅追加，默认保留 180 天 | 仅追加，无清理任务 | 审计表持续增长 |
| 事件保留 | 事件 30 天、回执至少 30 天 | 无清理任务 | 事件表持续增长；`resetRequired` 实际难触发 |
| `lastBackup` | 备份后更新，后台显示最近备份 | 键存在但从不写入 | 后台「最近备份」始终为空 |
| Drizzle schema 覆盖度 | — | `packages/db/src/schema.ts` **未包含** `model_revisions.alias`、`channels.last_check_at/last_check_ok/last_check_message` | 仅影响 Drizzle 类型推导；运行时全部走裸 SQL，功能不受影响，但用 Drizzle 查询这些列会缺字段 |
| 事件序号连续性 | 项目 + 序号唯一 | `(project_id, seq)` 唯一，但 `seq` 由 `head_seq` 递增产生，中途事务回滚会让某号缺席 | 补拉时可能出现「缺号」，客户端需按 `seq` 排序应用并容忍缺号 |