# 架构决策记录

本文件记录当前实现的关键架构决策、理由与代价。每条决策标注状态：**已实现**（代码可验证）或 **计划书要求**（尚未落地）。

相关文档：[数据字典](data-dictionary.md)、[事件协议](events.md)、[节点注册规范](node-registry.md)、[接口清单](openapi.md)、[部署手册](deploy.md)。

---

## ADR-001 单仓库 + pnpm workspace，契约先行

**决策**：一个仓库容纳前端、服务端、Worker 与全部共享包；接口与事件定义集中在 `packages/contracts`（Zod），纯领域规则集中在 `packages/domain`。

**理由**：前端与后端共用同一套命令信封、事件结构与 DTO 类型，任何字段改名在类型检查阶段就会同时报错。计划书第 2 节要求「一个仓库、一套契约」。

**代价**：`packages/domain` 必须是浏览器安全的纯函数集合，不能引入 Node 专属 API。仓库内实际有一处服务端复用——`apps/worker/src/index.ts` 直接引用 `../../server/src/config.js` 复用配置校验，构建时由 esbuild 内联进 `worker.js`。

**约束**：数据库、供应商凭据与文件系统只存在于服务端（`apps/server`、`apps/worker`），前端只引入 `@aiw/contracts` 与 `@aiw/domain`。

---

## ADR-002 服务端排序 + 短租约，不引入 CRDT

**决策**：多人编辑采用「客户端提交持久化命令 → 服务端在短事务内串行化 → 广播事件」的模型，冲突判定精确到**对象**（节点 / 连线），同一节点同一时刻只允许一名编辑者。

**理由**：

- 产品边界明确要求「多人协作精度到节点」，首版不做同一段提示词的逐字合写（计划书第 0.1 节）。
- 画布是**有向无环图**：节点有明确的生成顺序、输入槽位与版本引用。CRDT 的优势在于无序文本与集合的合并，而这里冲突多数不是「两个合法结果二选一」，而是「谁先提交、谁说了算 + 其余人看到冲突提示」。
- 引入 CRDT 需要每个节点维护 CRDT 文档、快照与压缩策略，并且「上游版本变化」这类**语义**失效无法靠合并解决，仍需服务端计算。

**代价**：离线编辑只能暂存草稿，恢复后必须重新比对修订号并由用户确认，不能自动合并。冲突时提供「保留远端 / 复制我的草稿 / 另建节点」三个动作（`apps/web/src/components/ConflictDialog.tsx`）。

**当前实现要点**：

- 事务内先 `select * from projects where id = $1 for update` 锁定项目行，再校验权限、`opId` 去重与 `expectedRevs` 修订号，然后写变更、递增 `head_seq`、写事件与命令回执，提交后才返回并广播（`apps/server/src/services/commands.ts`）。
- 布局与内容分开计数：`layout_rev`（坐标）与 `content_rev`（参数、名称、模型、入边、当前版本选择）分别递增，`output_rev`（产物指针）单独递增。冲突检查按对象类型选择对应修订号。
- 撤销 / 重做是**用户本地**最近 50 条自己成功的可逆操作，提交的是带修订检查的逆命令；他人已修改时服务端拒绝，前端保留原状态并提示（`apps/web/src/state/canvas.ts`）。

---

## ADR-003 PostgreSQL 同时承担业务库、任务队列与事件日志

**决策**：不引入 Redis / RabbitMQ / Kafka。PostgreSQL 17 同时是业务真相、持久任务队列与事件日志。

**理由**：

- **部署面最小**：计划书明确要求「数据库承担队列和事件日志，避免部署 Redis」。单机部署只需要 db、app、worker 三个常驻容器，备份只需一套 `pg_dump` 流程。
- **事务一致性是硬需求**：任务创建必须与「冻结输入版本、预留配额、写事件」在**同一个事务**内完成；用外部队列无法在同一个事务里完成这些写入，只能引入补偿逻辑。
- **队列语义与本应用契合**：任务领取用 `FOR UPDATE SKIP LOCKED`，天然支持多 Worker 竞争；限流按渠道 / 用户计数查询，无需分布式锁服务。
- **事件日志需要与业务数据同源**：`project_events` 与业务表在同一个事务写入，不存在「业务已提交但事件丢失」的窗口。

**代价与缓解**：

| 代价 | 缓解 |
| --- | --- |
| 队列与业务查询争抢连接与锁 | 短事务（领取即提交）、`FOR UPDATE SKIP LOCKED`、按状态与到期时间建索引（`jobs_queue_idx`、`jobs_lease_idx`） |
| 轮询兜底带来固定延迟 | 事件补发轮询 700 ms、`headSeq` 对账 15 秒，详见 [事件协议](events.md) |
| 事件表增长 | 计划要求保留 30 天；**当前实现没有清理任务**，见下方差异 |

**队列与事件日志的具体机制**：

- 领取：`apps/worker/src/index.ts` 中 `claim()` 用 `for update of j skip locked` 领取到期（`next_run_at <= now()`）的 `queued` 任务，逐条检查渠道并发、用户并发（默认 2）、每分钟请求数上限；不满足就跳过该任务而不是阻塞整个队列。
- 租约：领取后 `lease_until = now() + 60s`，每 15 秒续期；`attempt` 递增作为执行凭据，最终事务核对 `attempt` 与状态。
- 事件：`project_events(project_id, seq)` 唯一，`seq` 由 `projects.head_seq` 递增产生；API 直接广播，Worker 写入的事件由 700 ms 轮询补发（`apps/server/src/realtime/hub.ts`）。

---

## ADR-004 单实例部署限制

**决策**：当前架构**只支持一个 API 实例**。计划书第 2 节已声明这一点，本节说明原因与未来演进路径。

**原因**：

1. **Socket.IO 房间是进程内状态**。`project:<id>` 房间、在线状态（presence）、租约广播都在单个进程的内存里（`apps/server/src/realtime/hub.ts` 的 `presence` / `joined` Map）。跨实例需要 Redis 适配器或 PostgreSQL LISTEN/NOTIFY 做广播中继。
2. **事件补发游标是进程内变量**。`lastEventId` 从 0 开始扫描 `project_events` 的 `bigserial` 主键；多实例各持一份游标，会互相重复补发或漏发。
3. **去重集合是进程内的**。`recent` Set 记录已广播的 `projectId:seq`，超过 5000 条即整体清空，重启后清空。
4. **租约表在数据库，广播不在**。租约本身是全局一致的（`node_leases` 表），但「租约变化」的通知只发给本进程房间里的客户端。
5. **迁移锁是全局的**。`runMigrations` 用 `pg_advisory_lock(812345678901234567)` 保证同一时刻只有一个迁移，但多实例同时启动会串行等待而不是冲突。

**演进路径（若必须多副本）**：

1. 先把事件分发从「进程内广播 + 轮询补发」改为 PostgreSQL `LISTEN/NOTIFY` 或引入 Redis 适配器，让 `lastEventId` 变成每实例独立的订阅游标；
2. 再把 presence 与拖拽预览迁移到共享存储（Redis 或数据库表），或明确接受「在线状态仅在本实例可见」的降级；
3. 最后才考虑水平扩容。

在上述改造完成前，`compose.yaml` 只部署一个 `app` 副本是**正确且必须**的用法。

---

## ADR-005 事件保留期与「快照重置」语义

**决策**：项目事件作为**补拉缓冲区**保留，而不是长期真相；业务真相始终在 `nodes` / `edges` / `versions` 等业务表。超出保留窗口的客户端必须重新加载快照。

**机制**（`apps/server/src/services/commands.ts` 的 `listEvents`）：

- 事件按项目 `seq` 严格递增，`(project_id, seq)` 唯一。
- 客户端用 `GET /api/v1/projects/:id/events?after=<seq>` 补拉。服务端比较 `after` 与该项目现存事件的 `min(seq)`：
  - 若 `after < minSeq - 1`，说明中间的事件已被清理，返回 `resetRequired: true`；
  - 若该项目一条事件都没有（`minSeq === null`）但 `after < headSeq`，同样返回 `resetRequired: true`。
- HTTP 层把该情形转为 **409 + `code: 'CONFLICT'` + `details.resetRequired: true`**（`apps/server/src/routes/graph.ts`）。

**与计划书的差异（需处理）**：

- 计划书第 8 节要求「事件保留 30 天，命令回执至少 30 天」。当前实现**没有事件清理任务**，`resetRequired` 分支只有在事件被外部删除后才会命中，实际长期不会触发。
- 计划书第 9 节把该情形的错误码写作 `RESET_REQUIRED`；当前 `ErrorCode` 枚举里没有该值，返回的是 `CONFLICT` + `details.resetRequired`。

建议后续补一个每日清理任务（删除 `created_at < now() - interval '30 days'` 的 `project_events` 与 `command_receipts`），并把错误码补齐为 `RESET_REQUIRED`。

---

## ADR-006 锁与租约

**决策**：节点级**短租约**（lease）而非悲观行锁或长锁。

**机制**（`apps/server/src/services/leases.ts`）：

| 项 | 值 | 说明 |
| --- | --- | --- |
| 租约粒度 | 节点 | `node_leases` 以 `node_id` 为主键，一个节点同时只有一条有效租约 |
| 有效期 | 30 秒 | `LEASE_TTL_SEC = 30` |
| 归属 | 用户 + 浏览器 tab | `user_id` + `tab_id`，同一用户不同 tab 也会互相占用 |
| 批量获取 | 全成或全败 | 一个事务内逐个 `insert ... on conflict do update ... where expires_at <= now() or (同用户同 tab)`；任一节点被他人占用则整体回滚并返回 423 |
| 释放 | 显式 + 自动 | 主动 `DELETE` 释放；应用每 60 秒清理过期租约（`purgeExpiredLeases`） |
| 冲突表现 | HTTP 423 `LOCKED` | 错误体 `details` 携带 `nodeId`、`holderId`、`holderName`、`expiresAt`，前端展示持锁人与到期时间 |

**与命令的关系**：命令信封可携带 `leaseId`。带租约的写命令会先检查租约是否仍然有效，失效时返回 423 并保留本地草稿；不带租约的命令在 `assertLeaseFree` 中同样会拒绝他人正在编辑的节点。

**删除的连锁检查**：删除节点时，除了节点自身，还要遍历**下游节点**，若下游被他人持锁则整批拒绝（`apps/server/src/services/commands.ts` 的 `node.delete` 分支）。

**边操作锁目标而非来源**：改线、换序、删除输入锁定的是**目标节点**（被输入方），因为真正可能被并发修改的是接收方。

---

## ADR-007 图片存储：本地卷 + 受控读取接口

**决策**：首版用本地持久卷 + `Storage` 接口，不直接挂载给浏览器。

**布局**（`packages/storage/src/storage.ts` 的 `storageKeyFor`）：

```
<DATA_ROOT>/projects/<projectId>/<sha256前2位>/<sha256>/{original,work,preview,thumb}.<ext>
```

- `original`：上传原件，保持原字节（用于去重与下载）。
- `work`：按 EXIF 方向旋转、去元数据后的规范图，作为供应商输入与预览来源。
- `preview`：长边 ≤ 1280；`thumb`：长边 ≤ 384。

**受控读取**：浏览器通过 `GET /api/v1/files/:id?variant=...` 取图，服务端按项目角色校验后返回二进制，带 `ETag`（`"<sha256>-<variant>"`）、`Cache-Control: private, max-age=3600` 与 `X-Content-Type-Options: nosniff`。数据目录不公开挂载。

**写入顺序**：先写 `.tmp-<pid>-<ts>` 再 `rename` 原子落盘；四个规格全部写成功才登记 `files` 记录，失败时清理已写文件。数据库记录先置 `staged`，被版本引用后转 `ready`；24 小时仍无引用的 `staged` 文件被后台任务隔离为 `orphaned` 并删除磁盘文件。

**去重**：`files(project_id, sha256)` 唯一。同一项目内相同文件再次使用允许产生独立版本。

**扩展路径**：`Storage` 接口已抽象，替换为 S3 / OSS 时只需新增一个实现。

---

## ADR-008 供应商密钥的加密与出站管控

**决策**：渠道密钥只写不读；出站地址必须命中允许列表。

**加密**：AES-256-GCM，独立主密钥 `PROVIDER_MASTER_KEY`（base64 解码后 32 字节），每次加密随机 12 字节 nonce，`keyId` 作为 AAD 参与认证。密文、nonce、tag 与 keyId 分列保存于 `secrets` 表（`apps/server/src/crypto.ts`）。

- 浏览器只会看到 `secretConfigured`（布尔）与 `secretUpdatedAt`。
- 渠道地址变更时生成新修订并**删除旧凭据**，避免旧密钥被自动发往新目标（`apps/server/src/services/admin.ts` 的 `patchChannel`）。
- 主密钥与数据库分离保管，主密钥单独备份。

**出站策略**（`packages/providers/src/http.ts`）：

- 必须 HTTPS；仅 `443` / `80` 端口；主机名必须在 `PROVIDER_ALLOWED_HOSTS` 内。
- 生产环境不允许本机地址与 HTTP（`allowLocalUpstream = !isProduction`），Mock 协议只在开发 / 测试下可用。
- `redirect: 'manual'`，拒绝跟随任意重定向。
- 响应体积上限 `MAX_DOWNLOAD_BYTES * 4`（20 MiB × 4 = 80 MiB）；供应商返回短期 URL 时立即拉取，来源与体积同样受限。
- 错误只返回分类与 `traceId`，不把上游原始响应回显给用户。

---

## ADR-009 单实例内的鉴权模型

**决策**：会话令牌只存摘要，写操作校验 `Origin` 与 CSRF 令牌。

- 会话 Cookie `aiw_session`：`HttpOnly`、`Secure`（生产）、`SameSite=Lax`、`Path=/`；空闲 8 小时、绝对 24 小时，滑动续期但不越过绝对上限。
- 服务端只存 `digest(token)`（SHA-256），泄漏数据库不足以还原令牌。
- 所有写接口（POST / PATCH / PUT / DELETE）调用 `assertCsrf`：校验 `x-csrf-token` 与会话中的 CSRF 令牌（`timingSafeEqual`），并校验 `Origin` 等于 `PUBLIC_ORIGIN`。
- Socket 握手校验同一会话 Cookie 与允许来源；每 30 秒复核会话与项目权限，失效即推送 `project.revoked` 并移出房间。
- 权限按**资源实际所属项目**判定，不信任客户端提交的角色或项目归属（`apps/server/src/services/access.ts`）。
- 生产模式下 `AIW_DEV_MOCK_AUTH=true` 直接拒绝启动（`apps/server/src/config.ts`）。

---

## ADR-010 任务状态机与「不重复付费」

**决策**：任务状态与「是否已外发」是两个正交维度，任何不确定都收敛到 `unknown`。

**状态流转**（`packages/contracts/src/jobs.ts`、`apps/worker/src/index.ts`）：

```
queued ──▶ claimed ──▶ dispatching ──▶ running ──▶ persisting ──▶ succeeded / partial
   │          │            │             │            │
   └─▶ canceled └─▶ failed  └─▶ unknown  └─▶ failed └─▶ failed（仅重试本地处理）
```

**关键判定**：

- 适配器抛出的 `ProviderError` 带 `definitelyNotDispatched` 与 `retryable` 两个标志。
  - **确定未外发**（连接阶段失败、明确未接单的 429、参数错误、鉴权失败、内容拦截、无图）→ 可安全重试或直接失败，不重复付费。
  - **已外发但结果未知**（发送后超时、未知 5xx、Worker 失联）→ 状态置 `unknown`，**禁止自动再次付费**，需管理员核对。
- `unknown` 任务会占用节点的活动任务唯一索引，因此用户「明确确认风险后才能新开任务」。
- 结果先落持久暂存（`jobs.staged_results` + 磁盘文件），再进入 `persisting`；Worker 崩溃后由 `recover()` 从暂存继续，**不重新外发**。
- 唯一约束 `(job_id, output_index)`（部分索引）保证同一任务的每个输出只入库一次。

**费用**：`estimated_amount`（按模型单价 × 张数预估）与 `reported_amount`（供应商实报）分列，配合 `usage_source`（`estimate` / `reported` / `unknown`）。未知费用**单列**，绝不记零（`packages/contracts/src/jobs.ts` 的 `JobUsageSchema`）。

---

## ADR-011 版本不可变与「基于旧配置」标记

**决策**：版本记录不可变；晚到结果只进历史，不抢占当前指针。

- 每个素材 / 生图节点有独立的递增 `number` 与可空的 `current_version_id`；版本记录包含文件、尺寸、创建者、任务、规范化参数、供应商模型 ID、适配器版本、按顺序解析的参考版本与输入签名 `input_hash`。
- 生成期间若提示词、输入、模型配置或当前版本指针发生变化，最终事务比对 `output_rev` 与 `content_rev`，不匹配时**不切换当前版本**，并把该版本标记 `based_on_old_config = true`。
- 软删除节点的晚到结果只记入历史（`versions` 保留，节点指针不动）。
- 「选择历史图片」与「恢复参数」是两件事：`version.select` 只改指针，`node.restoreConfig` 才把历史参数写回草稿，并可选择按当时版本固定入边（`mode='pinned'`）。

---

## ADR-012 输入签名与失效传播

**决策**：失效状态用**签名 + 结构比较**计算，而不是靠事件触发增量更新。

- 签名（`packages/domain/src/staleness.ts` 的 `computeInputSignature`）取规范化提示词、负面词、尺寸、质量、张数、seed、透明背景、模型配置修订标识，以及按槽位排序的输入版本 ID 与文件内容摘要。
- **不参与签名**：坐标、节点名、时间、密钥、显示名、价格。这样移动节点不会让下游全部变脏。
- 签名用纯 TypeScript SHA-256 实现（`packages/domain/src/sha256.ts`），浏览器与服务端算出同一结果，便于前端预判。
- 状态按拓扑序传播，优先级：**链未完成 > 直接更新 > 参数已改 > 正常**，同时保留全部原因（`reasons` 数组）。
- 固定边（`mode='pinned'`）**截断**该路径上的失效传播；跟随边读取来源当前版本。

---

## ADR-013 数据库承担唯一真相，事件表不是回放源

**决策**：任何长期一致性判断都直接查业务表，不从第一条事件重放。

理由：事件表有保留期、可能被清理、载荷不含图片与凭据；业务表有完整的当前状态与约束。事件只承担「把变化推给在线端」和「短时间内的补拉」两个职责。计划书第 8 节同此要求。

---

## ADR-014 迁移策略：顺序 SQL + 独占锁 + 可从空库重放

**决策**：迁移文件为纯 SQL，按文件名排序执行，已应用版本记录在 `schema_migrations`。

- `runMigrations` 先取 `pg_advisory_lock(812345678901234567)`，保证并发启动时只有一个执行者。
- 每个文件在独立事务中执行并登记版本；失败则回滚该文件并抛错，不会留下半应用状态。
- 所有迁移都写成「可从空库重放」的形式（`create table if not exists`、`add column if not exists`）。
- 生产中 `migrate` 是一次性容器，`app` 与 `worker` 通过 `depends_on: service_completed_successfully` 等待它成功退出。
- 迁移目录默认取镜像内的 `/app/packages/db/migrations`，可用环境变量 `AIW_MIGRATIONS_DIR` 覆盖（`apps/server/src/index.ts`）。

**迁移顺序**：`0001_init.sql`（全部基础表与约束）→ `0002_channel_checks.sql`（渠道最近检查结果）→ `0003_model_revision_alias.sql`（业务别名下沉到模型修订，草稿改动发布前不影响线上目录）。

---

## 当前实现与计划书要求的差异汇总

| 项 | 计划书要求 | 当前实现 | 影响 |
| --- | --- | --- | --- |
| 事件保留 30 天 | 每日清理过期事件与回执 | 无清理任务；`resetRequired` 分支实际难触发 | 事件表持续增长；补拉窗口实际无限 |
| 审计日志保留 180 天 | 仅追加，默认保留 180 天 | 仅追加，无清理 | 审计表持续增长 |
| 重置错误码 | `RESET_REQUIRED` | HTTP 409 + `code: 'CONFLICT'` + `details.resetRequired` | 前端需读 `details.resetRequired`（现前端已如此实现） |
| 维护模式 | 应用层有维护模式，停止新写入 | 应用无维护模式开关；`system_state` 表仅被读取 `lastBackup` 且从不写入 | 备份脚本改用「数据库只读 + 暂停 Worker」实现维护模式，见 [部署手册](deploy.md) |
| 备份时间记录 | 备份后更新 `lastBackup`，后台显示 | `system_state.lastBackup` 从未被写入 | 后台「最近备份」始终为空 |
| 成员单个查询 | `GET /projects/:id/members/:userId` | 无该路由；只有列表 `GET .../members` 与 `PUT` / `DELETE .../members/:userId` | 当前前端无需单查，无影响 |
| 文件规格 | 读取时指定 thumb / preview / original | 额外支持 `variant=work`（去元数据规范图） | 多暴露一个受权规格，非公开直链 |
| 事件列表分页 | 列表默认 30、最大 100 | 事件接口默认 200、上限 500 | 仅影响补拉批量大小 |
| 多副本部署 | 未来多副本需先引入跨实例广播与在线状态共享 | 仍是单实例（见 ADR-004） | 扩容前必须先做广播改造 |
| 队列并发 | 全局 4、渠道 2、用户 2 | 全局 `WORKER_CONCURRENCY`（默认 4）、渠道 `limits.concurrency`（默认 2）、用户硬编码 2 | 一致 |
| 节点租约 | 30 秒到期，每 10 秒续租 | 30 秒到期；续租由前端按需调用 `PATCH .../leases/:leaseId` | 续租频率由前端决定 |
| 任务租约 | 60 秒，每 15 秒续期 | 60 秒，每 15 秒续期 | 一致 |
| 配额日界 | 统一企业时区日界 | `todayInTz` 按 `APP_TIMEZONE` 计算 | 一致 |