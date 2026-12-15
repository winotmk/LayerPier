# AI 图像工作台（ai-image-workbench）

自托管的团队图像生成工作台：飞书登录、多人实时协作画布、节点化生图流程、版本与依赖追踪、任务队列、管理后台与 Docker Compose 部署。

技术栈：pnpm workspace + TypeScript strict + Node.js 24 + React 19 / Vite（前端）+ Fastify 5 / Socket.IO 4（服务端）+ PostgreSQL 17（业务库、队列与事件日志）+ Sharp（图片处理）+ 独立 Worker。

> 文档以代码为准。若文档与《产品与开发计划书》存在差异，会在相应章节标注「当前实现」与「计划书要求」。

## 文档索引

本机 Docker 部署请参阅[局域网与飞书登录简明配置](docs/feishu-local.md)。已有管理员可以通过「管理后台 → 飞书登录」配置自建应用，保存后立即生效。

| 文档 | 内容 |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | 架构决策记录：分层、为什么用 PostgreSQL 做队列与事件日志、为什么不做 CRDT、单实例限制、事件保留期、锁与租约 |
| [docs/data-dictionary.md](docs/data-dictionary.md) | 按迁移文件逐表说明关键列、约束、复合外键、部分唯一索引与延迟约束 |
| [docs/events.md](docs/events.md) | 事件协议与 Socket 事件：名称、载荷、序号、去重与补拉规则、resetRequired 语义 |
| [docs/node-registry.md](docs/node-registry.md) | 节点与连线注册规范：asset / generate / note 的输入输出、边规则、命令清单与 payload |
| [docs/adapter-guide.md](docs/adapter-guide.md) | 新增供应商适配器：接口、错误分类、出站地址与体积限制、需要补的测试 |
| [docs/openapi.md](docs/openapi.md) | 接口清单：方法、路径、请求体、响应、错误码、统一前缀与 envelope |
| [docs/deploy.md](docs/deploy.md) | 中文部署手册：前置条件、反代、环境变量、初始化、启动顺序、健康检查、升级、回滚、备份恢复、故障排查 |
| [docs/user-manual.md](docs/user-manual.md) | 用户手册：画布键位、固定引用、历史版本、锁冲突、费用未知等 |
| [docs/admin-manual.md](docs/admin-manual.md) | 管理员手册：飞书应用配置、渠道与密钥、模型能力与发布、账号停用、限额、升级与巡检 |

## 目录结构

```
ai-image-workbench/
├─ apps/
│  ├─ server/        # Fastify API：REST、Socket.IO、静态前端、CLI（migrate / promote-admin / seed-dev / create-dev-user）
│  ├─ web/           # React 画布前端（React Flow 12 + Zustand + TanStack Query）
│  └─ worker/        # 独立 Worker：领取任务、调用供应商、落库与结算
├─ packages/
│  ├─ contracts/     # Zod 契约：命令信封、事件、DTO、Socket 事件名
│  ├─ domain/        # 纯领域逻辑：图规则、权限、失效计算、能力校验、SHA-256
│  ├─ db/            # 迁移与连接池（PostgreSQL）
│  ├─ providers/     # 供应商适配器：mock / openai-images / gemini / minimax-h3-image
│  ├─ storage/       # 图片读写与格式校验（Sharp）
│  └─ testkit/       # 测试夹具与模拟上游
├─ deploy/           # 部署脚本：init / backup / restore / verify
├─ docs/             # 本目录文档
├─ scripts/          # 开发与构建脚本
├─ tests/integration/# 集成测试
├─ compose.yaml      # db / migrate / app / worker
├─ Dockerfile        # 单镜像承载 API、Worker 与一次性 migrate
└─ .env.example      # 环境变量模板（不含任何真实密钥）
```

## 常用命令

Windows PowerShell 下用 `pnpm.cmd`，其他平台用 `pnpm`。下文统一写作 `pnpm`。

| 目的 | 命令 |
| --- | --- |
| 安装依赖 | `pnpm install` |
| 开发（同时起 API、Worker、前端） | `pnpm dev` |
| 仅起 API / Worker / 前端 | `pnpm --filter @aiw/server dev` / `pnpm --filter @aiw/worker dev` / `pnpm --filter @aiw/web dev` |
| 构建（前端静态资源 + API/Worker 单文件） | `pnpm build` |
| 类型检查 | `pnpm typecheck` |
| 静态检查 | `pnpm lint` |
| 全部测试 | `pnpm test` |
| 仅单元测试 | `pnpm test:unit` |
| 仅集成测试（需真实 PostgreSQL） | `pnpm test:integration` |
| 端到端测试 | `pnpm test:e2e` |
| 执行数据库迁移 | `pnpm migrate` 或 `node apps/server/dist/server.js migrate` |
| 提升首位管理员 | `pnpm promote-admin -- --tenant <tenant_key> --open-id <open_id>` |
| 创建开发账号 | `pnpm --filter @aiw/server cli create-dev-user --open-id dev1 --name 张三` |
| 写入本地模拟渠道与模型 | `pnpm --filter @aiw/server cli seed-dev` |

集成测试需要一个可连接的 PostgreSQL，地址通过 `AIW_TEST_DATABASE_URL` 提供（见 `scripts/vitest-global-setup.ts` 与 `.github/workflows/ci.yml`）。

## 最短启动（本地开发）

1. 准备 PostgreSQL 17，建库 `aiw` 与用户 `aiw`。也可以用 Docker 启动一个本机开发库：

   ```bash
   docker run --name layerpier-db --rm -d -p 127.0.0.1:5432:5432 -e POSTGRES_USER=aiw -e POSTGRES_PASSWORD=aiw -e POSTGRES_DB=aiw postgres:17-alpine
   ```

2. 安装依赖，并在要启动应用的终端设置开发环境变量。以下命令适用于 PowerShell，其他 shell 可用 `export` 设置相同变量。

   ```powershell
   corepack pnpm install --frozen-lockfile
   $env:NODE_ENV = 'development'
   $env:AIW_DEV_MOCK_AUTH = 'true'
   $env:DATABASE_URL = 'postgres://aiw:aiw@127.0.0.1:5432/aiw'
   $env:PUBLIC_ORIGIN = 'http://localhost:5173'
   ```

3. 初始化数据库，发布本地模拟生图模型。

   ```powershell
   corepack pnpm migrate
   corepack pnpm --filter @aiw/server cli seed-dev --mock-base-url http://127.0.0.1:8790
   ```

4. 在另一个终端启动模拟服务。它返回测试图片，可用于检查文生图和参考图流程。

   ```powershell
   corepack pnpm --filter @aiw/testkit mock-upstream
   ```

5. 回到步骤 2 的终端启动应用。

   ```powershell
   corepack pnpm dev
   ```

6. 打开 [本地工作台](http://localhost:5173)，选择「模拟登录」，新建项目后可粘贴图片或创建生图节点。点「模型与 API」可直接添加并启用真实模型，也可在管理后台配置更细的能力和限额，见 [管理员手册](docs/admin-manual.md)。

   使用 AiHubMix 时，选择「AiHubMix · Nano Banana 3」，粘贴密钥后点「添加并启用」。新建生图节点优先使用这个模型，手动指定的账号默认值优先级更高。已有节点保持原来的模型。升级旧安装时需执行 `pnpm migrate`，并将 `aihubmix.com` 加入 API 与 Worker 的 `PROVIDER_ALLOWED_HOSTS` 后重启。

接入 MiniMax 时，渠道协议选「MiniMax H3 图像」，地址填 `https://api.minimax.cn/v1`，通过渠道的密钥表单保存 API Key。以 `MiniMax-H3-Image` 为模型 ID 发布后，就能在生图节点选择它。文生图和参考图编辑分别使用 MiniMax 的对应接口。[MiniMax 文生图](https://platform.minimax.cn/docs/api-reference/image-generation-h3-generations) · [MiniMax 图片编辑](https://platform.minimax.cn/docs/api-reference/image-generation-h3-edits)

## 生产初始化

生产部署以 Linux 主机 + Docker Compose 为目标，完整步骤见 [docs/deploy.md](docs/deploy.md)。要点：

1. 准备固定 HTTPS 域名与证书，反代保留 Host 与 WebSocket。
2. 执行初始化脚本生成独立随机密钥与数据目录（不覆盖已有密钥）：

   ```bash
   sudo bash deploy/init.sh --public-origin https://workbench.example.com
   ```

3. 在飞书开放平台登记回调地址 `https://<域名>/api/v1/auth/feishu/callback`，并把 `FEISHU_APP_ID` / `FEISHU_APP_SECRET` / `FEISHU_TENANT_KEY` 写入 `.env`。
4. 启动：

   ```bash
   docker compose up -d
   docker compose ps
   ```

   `migrate` 是一次性容器，`db` 健康检查通过后独占迁移锁，成功退出后 `app` 与 `worker` 才启动。
5. 首位管理员：让管理员本人先完成一次飞书登录，再在部署主机上提升角色：

   ```bash
   docker compose exec app node apps/server/dist/server.js cli promote-admin --tenant <tenant_key> --open-id <open_id>
   ```

   首位访问者不会自动成为管理员。
6. 登录后依次完成：新建渠道 → 配置密钥 → 校验地址与鉴权 → 新建模型并发布 → 小尺寸试生成 → 验证历史、缩略图与用量。
7. 首次备份，并在独立临时目录恢复一次，记录恢复耗时与校验结果。

**安全底线**：数据库与图片卷不得暴露到公网；`PROVIDER_MASTER_KEY` 必须单独备份；生产环境禁止开启 `AIW_DEV_MOCK_AUTH`（开启时服务直接拒绝启动）。

## 故障恢复入口

| 症状 | 处理 |
| --- | --- |
| 服务启动即退出并列出缺失配置项 | 按提示补齐 `.env`（`PUBLIC_ORIGIN` / `DATABASE_URL` / `SESSION_SECRET` / `PROVIDER_MASTER_KEY`） |
| `/health/ready` 返回 503 | 看 `data.checks`：`database` / `migrations` / `storage` 分别对应连库、跑迁移、检查数据卷 |
| 迁移未执行 | `docker compose run --rm migrate` |
| 任务卡在 `unknown`（结果待核对） | 管理员在管理后台「任务」中核对并标记成功 / 失败 / 放弃；不要直接重跑，避免重复扣费 |
| 任务卡在 `queued` 不动 | 检查 `worker` 容器与 `GET /api/v1/admin/health` 的 `workerAlive`、`queueLength`、`oldestQueuedAgeSec` |
| 磁盘告警 | 剩余 < 15% 告警，< 5% 暂停新上传与生成；清理旧备份或扩容 |
| 误删项目或节点 | 项目在回收站可恢复；节点用「恢复」命令；版本历史不随节点删除而删除 |
| 需要回到备份点 | 见 [docs/deploy.md](docs/deploy.md) 的「备份与恢复」，用 `deploy/restore.sh` 恢复到全新空库与空卷 |

## 尚未联调的能力（发布说明首页必须保留）

以下能力在代码中已实现但**尚未与真实外部系统联调**，不得记为真实通过：

- **飞书真实登录**：当前只跑通模拟身份与本地链路；真实企业授权、回调域名验证、跨企业拒绝未在真实租户验证。
- **两种真实图像协议**：`openai-images` 与 `gemini` 适配器均按公开文档实现，但未用真实供应商账号与真实计费额度验证文生图与图生图。
- **真实备份恢复演练**：备份 / 恢复 / 校验脚本已提供，但未在生产容量下完成端到端恢复演练，RPO / RTO 无实测数据。

此外还有若干「当前实现」与计划书要求不一致的点，见各文档中的差异标注，以及交付报告的差异清单。

## 许可与数据边界

提示词与参考图会发送到管理员配置的供应商服务地址，渠道详情中会显示实际的数据传输提示。渠道密钥只写不读，服务端以独立主密钥做 AES-256-GCM 加密保存；浏览器只会看到「是否已配置」与最近更新时间。
