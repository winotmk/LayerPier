# 事件协议与 Socket 事件

本文件描述持久事件的格式、序号与补拉规则，以及 Socket.IO 通道上的全部客户端 / 服务端事件。

权威定义：`packages/contracts/src/graph.ts`（`EventKindSchema`、`ProjectEventSchema`、`EventsResponseSchema`、`LeaseSchema`、`PresenceUserSchema`）与 `packages/contracts/src/socket.ts`（客户端 / 服务端事件名、载荷 schema）。实现位于 `apps/server/src/services/commands.ts`（写事件）与 `apps/server/src/realtime/hub.ts`（广播）。

---

## 1. 持久事件

### 1.1 事件结构

```ts
interface ProjectEvent {
  projectId: string;      // UUID
  seq: number;            // 项目内递增序号，bigint
  opId: string | null;    // 来源命令的 opId；系统写入的事件为 null
  actorId: string | null; // 操作者；系统事件为 null
  kind: EventKind;        // 事件类型
  payload: Record<string, unknown>; // 载荷
  createdAt: string;      // ISO 8601
}
```

载荷固定为 `{ changes: Change[], warnings?: string[] }`（写命令产生）或 `{ jobId, ... }`（任务类事件）。**事件不内嵌图片、凭据或大体积历史**。

### 1.2 事件类型一览

| kind | 触发命令 / 场景 | 载荷要点 |
| --- | --- | --- |
| `node.created` | `node.create`、`node.createWithInputs` | `changes`: `node.upsert` + 每个输入边的 `edge.upsert` |
| `node.patched` | `node.edit`、`node.patch`、`node.restoreConfig` | `changes`: `node.upsert`（恢复配置时还含 `edge.upsert`） |
| `node.moved` | `node.moveMany` | `changes`: 每个节点一条 `node.moved` |
| `node.deleted` | `node.delete` | `changes`: `node.delete` + 相邻边的 `edge.delete` + 受影响目标节点的位置压缩 |
| `node.restored` | `node.restore` | `changes`: `node.upsert` |
| `edge.created` | `edge.connect` | `changes`: `edge.upsert` + 目标节点 `node.upsert` |
| `edge.removed` | `edge.remove` | `changes`: `edge.delete` + 位置压缩 + 目标节点 `node.upsert` |
| `edge.reordered` | `edge.reorder` | `changes`: 全部输入边的 `edge.upsert` |
| `edge.modeChanged` | `edge.setMode` | `changes`: `edge.upsert` + 目标节点 `node.upsert` |
| `version.created` | `asset.attach`（上传绑定为新版本）、Worker 落库 | `changes`: `version.created` + `node.upsert` |
| `version.selected` | `version.select` | `version.selected` + `node.upsert` |
| `version.deleted` | `version.delete` | `version.deleted`，删除当前版本时还含切换输出的变更 |
| `job.updated` | 任务入队 / 取消 / Worker 结算 | `{ jobId, status, nodeId }`；Worker 结算还含 `changes` 与 `basedOnOldConfig` |
| `project.renamed` | `project.rename`、项目改名（PATCH） | `{ title }` |
| `project.metaChanged` | 项目归档 / 取消归档（PATCH） | `{ archived }` |
| `member.changed` | 成员增删改、转移所有权 | `{ userId, role }` / `{ userId, removed: true }` / `{ ownerId }` |

### 1.3 change 操作（op）

事件里的 `changes` 描述**已提交的规范变更**，客户端据此更新本地图：

| op | 载荷 | 客户端动作 |
| --- | --- | --- |
| `node.upsert` | `{ node: NodeDTO }` | 按 ID 覆盖节点 |
| `node.moved` | `{ id, x, y, layoutRev }` | 只更新坐标与布局修订号 |
| `node.delete` | `{ id, affected: string[] }` | 删除节点并清理相邻边 |
| `edge.upsert` | `{ edge: EdgeDTO }` | 按 ID 覆盖连线 |
| `edge.delete` | `{ id }` | 删除连线 |
| `version.created` | `{ version: VersionDTO }` 或 `{ versionId, nodeId, number }` | 追加版本并刷新节点指针 |
| `version.selected` | `{ nodeId, versionId, version }` | 切换输出，清空时版本 ID 与版本对象均为 null |
| `version.deleted` | `{ nodeId, versionId }` | 从可选版本中移除 |
| `project.renamed` | `{ title }` | 更新项目名 |

### 1.4 序号（seq）

- `projects.head_seq` 是项目内唯一序号源。每次写入事件都在同一事务内 `head_seq = head_seq + 1` 并取回新值作为 `seq`。
- `(project_id, seq)` 唯一，事件在项目内**严格有序**。
- 序号在**事务提交后**才被广播；事件先落库再推送，因此「已提交」与「已广播」之间存在毫秒级窗口，靠补拉兜底。
- 中途事务回滚会导致某个 `seq` 缺席。客户端按 `seq` 排序应用，并容忍缺号（不因缺号停止应用）。
- 事件表的 `id`（`bigserial`）是**全局**递增游标，仅用于广播补发扫描，与项目内 `seq` 是两套编号。

### 1.5 去重规则

**服务端**：

- API 进程内的 `recent` 集合记录已广播的 `projectId:seq`；`broadcastRaw` 在推送前写入集合，轮询补发时命中集合即跳过。
- 集合超过 5000 条整体清空；进程重启后清空。清空或重启带来的重复推送由客户端按 `seq` 幂等处理。

**客户端**：

- `applyEvent` 的第一条规则是 `if (event.seq <= state.headSeq) return;` —— **按 `seq` 幂等**，重复、乱序到达的旧事件一律丢弃。
- 事件可能**先于**命令响应到达；命令响应与广播以 `seq` 和 `opId` 去重，两者顺序不作保证。

### 1.6 补拉规则

补拉走 REST，不走 Socket：

```
GET /api/v1/projects/:id/events?after=<lastSeq>&limit=<n>
```

- `after` 为客户端已应用的最大 `seq`（默认 0）；`limit` 默认 200、上限 500。
- 服务端返回 `{ events, headSeq, resetRequired }`，`headSeq` 是服务端当前的序号水位。
- 客户端在三种时机补拉：
  1. Socket 连接成功、收到 `project.joined` 且 `project.joined.headSeq > 本地 headSeq`；
  2. 收到 `sync.head` 且 `sync.head.headSeq > 本地 headSeq`（服务端每 15 秒对在场项目广播一次）；
  3. 离线恢复网络后（`online` 事件）先 `reloadSnapshot()` 再比对修订号。
- 首次加载顺序：**先订阅 Socket 并缓冲事件，再拉快照**，快照就绪后按 `seq > headSeq` 依次应用缓冲的事件，避免加载窗口内丢事件。

### 1.7 resetRequired 语义

`resetRequired` 表示**客户端落后太多，中间事件已不可得**，必须丢弃本地增量、重建全量状态。

**判定**（`apps/server/src/services/commands.ts` 的 `listEvents`）：

```
minSeq = 该项目现存事件的最小 seq
若 minSeq !== null 且 after < minSeq - 1        → resetRequired = true
若 minSeq === null 且 after < headSeq            → resetRequired = true   // 事件已全部被清理
否则                                            → resetRequired = false
```

**响应形态**：

| 场景 | HTTP | 响应体 |
| --- | --- | --- |
| 正常补拉 | 200 | `{ data: { events, headSeq, resetRequired: false }, traceId, headSeq }` |
| 需要重置 | **409** | `{ code: 'CONFLICT', message: '事件已超出保留窗口，请重新加载快照', traceId, details: { resetRequired: true, headSeq } }` |

**客户端行为**（`apps/web/src/hooks/useProjectSync.ts`）：收到 `resetRequired` 或 409 且 `details.resetRequired` 为真时，调用 `reloadSnapshot()` 重新拉取 `GET /projects/:id/snapshot` 与 `GET /projects/:id`，并清空本地未确认队列。

**与计划书的差异**：计划书第 9 节将该情形的错误码写作 `RESET_REQUIRED`；当前 `ErrorCode` 枚举没有该值，实现返回 `CONFLICT` + `details.resetRequired`。前端已按 `details.resetRequired` 实现，二者兼容，但外部调用方需要按 `details` 判断而不是按 `code`。

### 1.8 事件保留期

- 计划书第 8 节：事件保留 30 天，命令回执至少 30 天。
- **当前实现没有清理任务**，事件与回执不会被自动删除。因此 `resetRequired` 分支只有在事件被人工或外部删除后才会命中。
- 建议补一个每日清理任务删除超期事件与回执；在补齐之前，请按「事件表会持续增长」规划磁盘容量（见 [部署手册](deploy.md) 的容量估算）。

---

## 2. Socket.IO 通道

### 2.1 连接与握手

- 路径：`/socket.io`（`path: '/socket.io'`，`serveClient: false`）。
- 传输：`websockets` 与 `polling`（前端两者都开）。
- CORS：仅允许 `PUBLIC_ORIGIN`，`credentials: true`。
- 握手中间件校验：
  1. `Origin` 存在时必须等于 `PUBLIC_ORIGIN`，否则 `FORBIDDEN_ORIGIN`；
  2. 从 Cookie `aiw_session` 解析会话，无有效会话则 `UNAUTHORIZED`；
  3. 通过后 `socket.data.auth` 保存身份，`socket.data.sessionToken` 保存会话令牌。
- 心跳：`pingInterval` / `pingTimeout` 均为 20 秒。
- 房间名：`project:<projectId>`。

### 2.2 客户端 → 服务端

| 事件名 | 载荷 | 说明 |
| --- | --- | --- |
| `project.join` | `{ projectId: uuid, lastSeq?: number }` | 加入项目房间。服务端校验项目访问权（所有者或成员）后加入房间，回 `project.joined` 并 `ack({ ok, headSeq })`；无权限时 `ack({ ok: false, message })`。**`lastSeq` 被 schema 接受，但服务端不使用它做补拉**，补拉由客户端比较 `project.joined.headSeq` 后走 REST 完成 |
| `project.leave` | `{ projectId: uuid }` | 离开房间并清除本地在线状态 |
| `presence.update` | `{ projectId: uuid, selection: uuid[], cursor?: { x, y } | null }` | 上报选中与光标；非法载荷被静默忽略 |
| `drag.preview` | `{ projectId: uuid, dragId: string, nodeIds: uuid[], dx: number, dy: number, ended: boolean }` | 拖拽中间态预览。客户端**每秒最多 10 次**（100 ms 内合并丢弃），松手时 `ended: true` 必发。服务端用 `volatile` 发送，不保证送达 |

### 2.3 服务端 → 客户端

| 事件名 | 载荷 | 触发时机 |
| --- | --- | --- |
| `project.joined` | `{ projectId, headSeq, protocolVersion }` | 加入房间成功后立即发送 |
| `project.event` | `ProjectEvent` | 持久事件：API 直接广播，Worker 写入的事件由 700 ms 轮询补发 |
| `presence.changed` | `{ projectId, users: PresenceUser[] }` | 在线状态变化；拖拽预览用 `volatile` 单独发送一份 |
| `lease.changed` | `{ projectId, nodeId, lease: Lease | null }` | 节点租约获得 / 续期 / 释放 / 过期清理 |
| `project.revoked` | `{ projectId, reason }` | 权限被撤销、成员被移出、项目所有权转移、会话失效 |
| `catalog.changed` | `{ revision: string }` | 模型目录变更（发布、停用）。客户端收到后刷新目录缓存 |
| `sync.head` | `{ projectId, headSeq }` | 每 15 秒对在场项目广播序号水位 |

### 2.4 在线状态（PresenceUser）

```ts
interface PresenceUser {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  tabId: string;          // Socket.IO 的 socket.id
  selection: string[];   // 选中的节点 ID
  cursor: { x: number; y: number } | null;
  dragging: { nodeIds: string[]; dx: number; dy: number; dragId: string } | null;
}
```

- 在线状态**只保存在服务进程内存**，不落库、不进事件表。进程重启后在线状态清空。
- 视口、选择框与光标不进事件表；视口由前端按「用户 + 项目」在本地保存。

### 2.5 租约广播（Lease）

```ts
interface Lease {
  nodeId: string;
  userId: string;
  displayName: string;
  tabId: string;
  leaseId: string;        // 一次批量获取共享同一个 leaseId
  expiresAt: string;      // ISO 8601
}
```

`lease: null` 表示该节点的租约已释放或过期。获取接口返回的 `displayName` 在广播时可能为空串（`acquireLeases` 用空串占位），完整持有人信息以 `GET /projects/:id/leases` 为准。

### 2.6 周期性任务与兜底

| 周期 | 行为 | 目的 |
| --- | --- | --- |
| 700 ms | 扫描 `project_events` 中 `id > lastEventId` 的行并按房间广播 | 补发 Worker 等其他进程写入的事件（`broadcastRaw` 只覆盖 API 进程自己写的事件） |
| 15 s | 对每个在场项目广播 `sync.head` | 兜底「最后一条事件丢失后永久不更新」 |
| 30 s | 复核每个已加入连接的会话与项目权限 | 撤权 / 停用 / 注销后立即推送 `project.revoked` 并移出房间 |
| 60 s | 应用内清理过期租约与无引用文件 | 与 Worker 无关的后台维护（`purgeExpiredLeases`、`cleanupOrphanFiles`） |

### 2.7 协议版本

- `PROTOCOL_VERSION = 1`（`packages/contracts/src/socket.ts`）。
- 快照接口 `GET /api/v1/projects/:id/snapshot` 返回 `protocolVersion`，`project.joined` 也携带该值。
- 客户端与服务端协议版本不一致时**拒绝加入房间并要求刷新**。

---

## 3. 一次完整协作的时序

```
客户端                                  服务端                        数据库
  |  GET /projects/:id/snapshot            |                           |
  |--------------------------------------->|  BEGIN REPEATABLE READ   |
  |  { nodes, edges, versions, jobs,       |<-- 同一事务内一致读取 -----|
  |    statuses, leases, headSeq, role }   |                           |
  |  socket connect + project.join        |                           |
  |--------------------------------------->|  校验会话与项目权限        |
  |  project.joined { headSeq }            |                           |
  |  POST /projects/:id/commands           |                           |
  |  { opId, baseSeq, type, payload,       |  BEGIN; lock project row  |
  |    expectedRevs, leaseId? }            |  校验权限/opId/修订号      |
  |                                       |  写变更 + head_seq+1      |
  |                                       |  写 project_events        |
  |                                       |  写 command_receipts      |
  |                                       |  COMMIT                   |
  |  200 { opId, seq, changes, headSeq }   |                           |
  |  project.event (广播给房间)            |                           |
  |  applyEvent: seq <= headSeq ? 丢弃      |                           |
```

要点：命令响应与事件广播**顺序不保证**；客户端必须按 `seq` 与 `opId` 幂等处理。

---

## 4. 当前实现与计划书要求的差异

| 项 | 计划书要求 | 当前实现 | 影响 |
| --- | --- | --- | --- |
| 事件保留 30 天 | 自动清理 | 无清理任务 | 事件表持续增长；`resetRequired` 实际难触发 |
| 重置错误码 | `RESET_REQUIRED` | 409 + `CONFLICT` + `details.resetRequired` | 外部调用方需读 `details` |
| 重连用 `lastSeq` 补拉 | 客户端提交 `lastSeq`，服务端补发 | `project.join` 接受 `lastSeq` 但服务端不用；补拉由客户端比较 `project.joined.headSeq` 后走 REST | 行为等价，但服务端 `lastSeq` 形同虚设 |
| 数据库通知唤醒 | 可用通知唤醒，保留轮询兜底 | 只有 700 ms 轮询 | 端到端可见延迟上界约 700 ms |
| 命令回执保留 | 至少 30 天 | 无清理任务 | 回执表持续增长 |
