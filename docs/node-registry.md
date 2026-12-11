# 节点与连线注册规范

本文件规定画布上允许出现的节点类型、每种类型的输入输出、连线规则，以及全部命令的载荷格式。新增节点类型或命令时**必须**同步更新本文件与 `packages/contracts/src/graph.ts`。

权威定义：`packages/contracts/src/graph.ts`（`NodeTypeSchema`、`EdgeModeSchema`、`CommandTypeSchema`、`CommandPayloadSchemas`）、`packages/domain/src/graph.ts`（边规则）、`apps/server/src/services/commands.ts`（命令实现）。

---

## 1. 节点类型

| 类型 | 标识 | 输入 | 输出 | 行为 |
| --- | --- | --- | --- | --- |
| 素材 | `asset` | 无 | 当前图片版本 | 拖入 / 上传 / 粘贴 / 替换；每次替换产生一个新版本 |
| 生图 | `generate` | 0 到模型上限张**有序**图片 | 当前图片版本 | 无输入走文生图，有输入走图生图；允许多分支复用同一来源 |
| 便签 | `note` | 无 | 无 | 团队说明，不参与计算 |

### 1.1 asset（素材节点）

- **参数**：空对象 `{}`。服务端对 `asset` 强制归一化为 `{}`（`normalizeNodeParams`）。
- **产物**：上传后调用 `asset.attach` 命令，服务端为该节点创建一条 `versions` 记录（`job_id` 为 NULL），并把 `current_version_id` 指向它。
- **可作为图片来源**：`isImageSource(node)` 对 `asset` 与 `generate` 返回 true。
- **空状态**：没有当前版本时状态为 `needsGenerate`（提示「尚未上传图片」）。
- **替换素材**：把新文件上传后再次 `asset.attach`，产生新的版本号（`next_version` 递增），旧版本保留。

### 1.2 generate（生图节点）

- **参数**（`GenerateParamsSchema`，`.strict()`，服务端再次校验）：

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `prompt` | string | ≤ 4000，默认 `''` |
| `negativePrompt` | string | ≤ 2000，可选 |
| `size` | string | ≤ 64，可选；必须是模型 `capabilities.sizes` 中的 id |
| `quality` | string | ≤ 64，可选；必须是模型 `capabilities.quality` 中的 id |
| `count` | number | 整数 1–4，默认 1，且 ≤ 模型 `maxOutputs` |
| `seed` | number | 整数 0–2147483647，可选；仅当模型 `supportsSeed` |
| `transparent` | boolean | 可选；仅当模型 `supportsTransparentBackground` |

- **输出**：一次生成可出 1–4 张，按供应商返回顺序分配**连续**版本号；第一张成为当前版本，其余为候选（`version.select` 可切换）。
- **不能接收输入的节点类型**：只有 `generate` 可以作为连线目标。
- **模型必填**：提交生成前必须已选择模型，且模型 `published && enabled`，渠道 `enabled`。
- **能力交集**：管理员配置的能力必须落在适配器可实现范围内（`validateCapsAgainstAdapter`）；服务端在创建 / 修改节点与提交任务时都用 `incompatibleFields` / `validateParamsForModel` 再次校验。
- **规范化**：提示词统一换行、去首尾空白与行尾空格（`normalizePrompt`）；模型不支持的字段不发送、也会被拒绝。

### 1.3 note（便签节点）

- **参数**：`{ text: string }`，`text` ≤ 4000，默认 `''`。
- **不参与计算**：不能作为图片来源，也不能接收输入。
- **状态**：恒为 `ok`。

### 1.4 节点属性与修订号

| 属性 | 含义 | 递增时机 |
| --- | --- | --- |
| `contentRev` | 内容修订号 | 名称 / 参数 / 模型 / 入边 / 当前版本选择变化 |
| `layoutRev` | 布局修订号 | 坐标变化 |
| `outputRev` | 产物修订号 | `currentVersionId` 变化 |
| `nextVersion` | 下一个版本号 | 每次产生新版本后 +1 |

冲突检查按对象选择修订号：节点用 `contentRev`（拖动用 `layoutRev`），连线用 `rev`。

---

## 2. 连线（边）

### 2.1 边属性

| 属性 | 说明 |
| --- | --- |
| `id` | 边的唯一 ID |
| `projectId` | 所属项目 |
| `sourceId` / `targetId` | 来源节点 / 目标节点 |
| `position` | 目标节点上的输入槽位序号（0 起，连续） |
| `mode` | 引用模式：`follow`（跟随来源当前版本）/ `pinned`（固定指定版本） |
| `pinnedVersionId` | 固定模式下指向的版本（必须属于来源节点） |
| `rev` | 边修订号，用于冲突检查 |
| `deletedAt` | 软删除标记 |

### 2.2 引用模式

| 模式 | 解析规则 | 失效传播 |
| --- | --- | --- |
| `follow` | 取来源节点的 `current_version_id` | **传播**：来源变化会让下游显示「上游已更新」；来源自身未按最新输入生成时显示「上游链未完成」 |
| `pinned` | 取 `pinned_version_id` | **截断**：该路径上的上游变化不再向下游传播 |

- 切换引用模式但**解析到的版本未变**时，不需要重跑。
- 参考图的**槽位顺序与实际发给模型的顺序一致**；提示词里的「图 1」按当前槽位顺序解释，顺序改变时界面应提示。
- 固定模式必须指定版本，否则 `edge.setMode` 返回 422。

### 2.3 边规则（服务端在事务内再次校验）

`packages/domain/src/graph.ts` 的 `validateConnect` 拒绝以下情况（统一返回 HTTP 422 `UNPROCESSABLE`）：

| 规则 | 错误文案 |
| --- | --- |
| 来源或目标不存在 / 已删除 | 来源节点不存在或已删除 / 目标节点不存在或已删除 |
| 自连 | 不能连接节点自身 |
| 来源不是图片节点（便签） | 便签节点不能作为图片来源 |
| 目标不是生图节点 | 只有生图节点可以接收图片输入 |
| 形成环路（拓扑排序失败） | 该连接会形成环路 |
| 同一来源重复连接到该目标（两条跟随边） | 同一来源不能重复连接到该节点 |
| 同一来源的**同一版本**重复连接 | 同一来源的同一版本不能重复连接到该节点 |
| 输入位置冲突 | 输入位置冲突（`node.createWithInputs` 内） |

补充约束：

- 活动边的 `(target_id, position)` 由部分唯一索引保证唯一；删除边或节点后，受影响目标的槽位会被**压实**为 `0..n-1` 连续。
- 重排必须**提交该节点的全部输入边 ID 且集合相同**，否则 422（`validateReorder`）。
- 重排采用两段式更新（先写临时负位置，再写最终位置），避免唯一索引在交换位置时冲突。
- 删除节点时，其相邻边被软删除；**下游节点**会被遍历检查是否被他人持锁，是则整批拒绝。
- 连线**锁目标节点**（被输入方），不锁来源。
- 复制节点复制参数与入边，**不复制**运行中任务、历史与出边。

---

## 3. 命令清单

命令通过 `POST /api/v1/projects/:id/commands` 提交。

### 3.1 命令信封

```ts
interface CommandEnvelope {
  opId: string;          // uuid，客户端生成的稳定幂等键
  projectId: string;     // uuid，必须与路径一致
  baseSeq: number;       // 客户端已知的 headSeq（参考值，不参与冲突判定）
  type: CommandType;
  payload: Record<string, unknown>;
  expectedRevs?: Record<string, number>;  // 对象 ID -> 期望修订号
  leaseId?: string;      // 节点租约 ID
}
```

- 信封 `.strict()`：**拒绝未知字段**。
- `payload` 内部由 `CommandPayloadSchemas[type]` 逐类型校验，同样 `.strict()`。
- `expectedRevs` 的键：节点 ID → `contentRev`（拖动时用 `layoutRev`）；边 ID → `rev`。不匹配返回 409 `CONFLICT`，错误体带 `currentRev`。
- `projectId` 与路径不一致 → 422。
- 同一用户同一 `opId` + 相同载荷 → 返回首次结果并标记 `deduped: true`；载荷不同 → 409。

### 3.2 响应

```ts
interface CommandResult {
  opId: string;
  seq: number;         // 本次事件的项目内序号
  changes: Change[];   // 规范变更
  headSeq: number;
  deduped: boolean;
  warnings?: string[];
}
```

HTTP 200，envelope 为 `{ data, traceId, headSeq }`。

### 3.3 全部命令与载荷

#### node.create — 新建节点

```json
{ "id": "<uuid，可选>", "type": "asset|generate|note", "name": "<≤120，可选>",
  "x": 120, "y": 240, "params": {}, "modelId": "<uuid|null，可选>" }
```

- `id` 省略时服务端生成。
- `name` 省略时取默认值：素材 / 生图 / 便签。
- `type` 为 `generate` 时校验参数与模型能力。
- 事件：`node.created`。

#### node.createWithInputs — 新建生图节点并同时连接参考图

```json
{ "node": { "type": "generate", "x": 0, "y": 0, "params": {}, "modelId": "<uuid>" },
  "inputs": [ { "sourceId": "<uuid>", "position": 0, "mode": "follow|pinned",
                 "pinnedVersionId": "<uuid|null>" } ] }
```

- 只有 `generate` 类型可用，否则 422。
- `inputs` 最多 8 条；逐条走 `validateConnect`，槽位冲突返回 422。
- 事件：`node.created`（含节点与全部输入边）。

#### node.patch — 修改节点内容

```json
{ "nodeId": "<uuid>", "name": "<可选>", "params": { }, "modelId": "<uuid|null，可选>" }
```

- 触发节点租约检查与 `contentRev` 校验。
- `params` 按节点类型归一化；`generate` 再次校验模型能力。
- 事件：`node.patched`。

#### node.moveMany — 批量移动

```json
{ "moves": [ { "nodeId": "<uuid>", "x": 0, "y": 0 } ] }
```

- 1–300 条，逐个校验租约与 `layoutRev`。
- 事件：`node.moved`（每个节点一条变更）。

#### node.delete — 软删除节点

```json
{ "nodeId": "<uuid>" }
```

- 软删除节点并软删除相邻边；压实受影响目标的槽位。
- 下游节点被他人持锁 → 423，整批拒绝。
- **历史版本保留**，节点可恢复。
- 事件：`node.deleted`。

#### node.restore — 恢复被删除的节点

```json
{ "nodeId": "<uuid>" }
```

- 节点未被删除时返回 422「节点未被删除」。
- 事件：`node.restored`。

#### node.restoreConfig — 恢复历史版本的生成配置

```json
{ "nodeId": "<uuid>", "versionId": "<uuid>", "withInputs": false }
```

- 只有 `generate` 节点可用。
- 版本必须属于该节点且带 `configSnapshot`，否则 422。
- 把历史参数写回当前草稿；模型修订已不可用时保留当前模型并给出 `warnings`。
- `withInputs: true` 时按历史 `version_inputs` 把入边**固定**为当时的版本（`mode='pinned'`）；历史来源节点已删除则 422，提示先恢复节点或从保留的历史图片新建素材。
- 事件：`node.patched`。

#### asset.attach — 把上传文件绑定为素材版本

```json
{ "nodeId": "<uuid>", "fileId": "<uuid>" }
```

- 只有 `asset` 节点可用；文件必须属于当前项目且状态不为 `orphaned`。
- 服务端创建版本记录（`job_id` 为 NULL）、更新 `current_version_id` 与 `next_version`。
- 事件：`version.created`。

#### edge.connect — 建立连线

```json
{ "id": "<uuid，可选>", "sourceId": "<uuid>", "targetId": "<uuid>",
  "position": 0, "mode": "follow|pinned", "pinnedVersionId": "<uuid|null>" }
```

- 走全部边规则；`position` 省略或冲突时自动取下一个空闲槽位。
- 事件：`edge.created`。

#### edge.reorder — 重排输入顺序

```json
{ "targetId": "<uuid>", "edgeIds": ["<uuid>", "…"] }
```

- 必须提交该节点**全部**活动输入边 ID，集合必须相同（0–8 条）。
- 事件：`edge.reordered`。

#### edge.setMode — 切换引用模式

```json
{ "edgeId": "<uuid>", "mode": "follow|pinned", "pinnedVersionId": "<uuid|null>" }
```

- 切到 `pinned` 必须提供 `pinnedVersionId`，且该版本必须属于来源节点。
- 事件：`edge.modeChanged`。

#### edge.remove — 删除输入边

```json
{ "edgeId": "<uuid>" }
```

- 软删除并压实剩余槽位。
- 事件：`edge.removed`。

#### version.select — 切换当前版本

```json
{ "nodeId": "<uuid>", "versionId": "<uuid>" }
```

- 版本必须属于该节点。
- 只改指针，**不改写**参数草稿；下一次版本号仍取历史最大值加一。
- 事件：`version.selected`。

#### project.rename — 项目改名

```json
{ "title": "<1–120，去首尾空格>" }
```

- 仅项目所有者可执行（403）。
- 事件：`project.renamed`。

### 3.4 命令之外的事件入口

以下动作走专用 REST 端点，但**同样进入事件序列**：

| 动作 | 端点 | 事件 |
| --- | --- | --- |
| 项目归档 / 取消归档 | `PATCH /projects/:id` | `project.metaChanged` |
| 成员增删改 | `PUT` / `DELETE /projects/:id/members/:userId` | `member.changed` |
| 转移所有权 | `POST /projects/:id/transfer` | `member.changed`（载荷 `{ ownerId }`） |
| 提交生成任务 | `POST /nodes/:id/jobs` | `job.updated`（`status: 'queued'`） |
| 取消任务 | `POST /jobs/:id/cancel` | `job.updated`（`status: 'canceled'`） |
| Worker 结算 | Worker 内部 | `job.updated`（含 `changes` 与 `basedOnOldConfig`） |

---

## 4. 节点状态（失效）

`GET /api/v1/projects/:id/statuses` 返回每个节点的 `NodeStatus`：

```ts
interface NodeStatus {
  nodeId: string;
  kind: 'ok' | 'needsGenerate' | 'missingInput' | 'invalidConfig' |
        'upstreamUpdated' | 'upstreamChainIncomplete' | 'paramsChanged';
  reasons: Array<{ kind: string; message: string; nodeId?: string }>;
  inputSignature: string | null;          // 当前配置 + 输入算出的签名
  currentVersionInputHash: string | null; // 当前版本生成时的签名
  draftDirty: boolean;                    // 草稿与当前版本配置是否不同
}
```

判定优先级（按拓扑序传播，**同时保留全部原因**）：

| kind | 含义 |
| --- | --- |
| `invalidConfig` | 未选模型 / 模型停用 / 不支持参考图 / 参考图超上限 / 尺寸质量不匹配 |
| `missingInput` | 某个参考图尚未就绪（来源没有当前版本） |
| `needsGenerate` | 从未生成过 |
| `upstreamChainIncomplete` | 跟随边的上游自身尚未按最新输入生成 |
| `upstreamUpdated` | 跟随边的来源版本已变化 |
| `paramsChanged` | 参数草稿已改 / 固定引用变更 / 输入数量变化 |
| `ok` | 配置与输入就绪且与当前版本一致 |

- 固定边**截断**失效传播。
- 提交生成时若状态为 `invalidConfig` / `missingInput` / `upstreamChainIncomplete`，返回 409 并在 `details.earliestPendingNodeId` 指出最早待处理节点。
- 切换模型时列出不兼容项（`incompatibleFields`），保留原草稿并要求用户明确修正。

---

## 5. 新增节点类型的步骤

1. 在 `packages/contracts/src/graph.ts` 的 `NodeTypeSchema` 增加标识；
2. 在 `packages/domain/src/graph.ts` 的 `isImageSource` 与失效计算中明确该类型的行为（是否可作来源、是否接收输入、状态如何计算）；
3. 在 `apps/server/src/services/commands.ts` 的 `normalizeNodeParams` 与 `applyCommand` 中补充参数校验与落库；
4. 在 `EVENT_KIND` 映射中给出事件类型；
5. 在 `packages/contracts/src/graph.ts` 的 `CommandPayloadSchemas` 中补充相关命令；
6. 更新前端节点组件（`apps/web/src/components/canvas/nodes.tsx`）与状态元数据（`statusMeta.tsx`）；
7. 在本文件补一节节点说明，并更新 `docs/events.md` 的事件表与 `docs/openapi.md`（若新增端点）。

## 6. 新增命令的步骤

1. `CommandTypeSchema` 增加命令名；
2. `CommandPayloadSchemas` 增加载荷 schema（必须 `.strict()`）；
3. `apps/server/src/services/commands.ts` 的 `applyCommand` 实现，并在 `EVENT_KIND` 中映射事件；
4. 在 `packages/contracts/src/graph.ts` 的 `CommandTypeSchema` 之外，如涉及前端交互，同步更新 `apps/web/src/state/canvas.ts` 的命令构造；
5. 更新本文件第 3.3 节与 `docs/events.md` 的事件表。