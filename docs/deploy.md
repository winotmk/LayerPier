# 部署手册（中文）

目标环境：能运行 Docker Compose 的 Linux 主机或 NAS。所有模型经外部 API，宿主机**无需 GPU**。

建议规格：4 核 / 8 GiB / 独立数据盘起步；轻量试用可下调并发（`WORKER_CONCURRENCY`）。实际内存与磁盘需求以压测为准；群晖等 NAS 上部署前先核对架构、容器权限、可用内存与数据卷。

---

## 1. 前置条件

| 项 | 要求 |
| --- | --- |
| 主机 | Linux，能运行 Docker Engine 24+ 与 Docker Compose v2 |
| 域名 | 固定 HTTPS 域名 + 证书，成员浏览器可访问 |
| 反代 | 保留 Host 与转发协议，支持 WebSocket，上传体积上限略高于应用限制 |
| 出站 | 服务端能访问飞书开放平台与所配置的生图服务 |
| 飞书 | 企业自建应用已创建、已发布、已完成企业审批；回调地址已登记 |
| 存储 | 数据盘与备份盘；**数据库目录不得放入任何文件同步工具** |
| 备份目标 | 至少一份异机备份位置 |

**部署顺序（计划书第 10.1 节）**：

1. 准备域名、证书与反代；
2. 运行 `deploy/init.sh` 生成随机密钥与目录，填写环境变量；
3. `docker compose up -d`（db 健康 → migrate 独占迁移锁 → app / worker 启动）；
4. 企业用户首次登录，部署者用 CLI 提升首位管理员；
5. 管理员配置一个真实渠道，跑一次小尺寸试图，验证历史、缩略图与用量；
6. 用第二个账号验证协作；
7. 重启后验证同一项目与全部图片；
8. 执行首次备份，并在独立临时目录恢复一次，记录恢复耗时与校验结果。

---

## 2. 数据边界（必读）

- **数据库与图片卷不可公网访问。** `compose.yaml` 中 `db` 服务**不暴露任何端口**，只在 Compose 内部网络可达；`DATA_ROOT` 只挂载给 `migrate` / `app` / `worker` 三个应用容器，不对外发布。若你在 NAS 上额外开放了数据库端口或把数据目录挂在共享文件夹中，等同于把全部项目图片与凭据暴露到公网，请立即关闭。
- **主密钥需单独备份。** `PROVIDER_MASTER_KEY` 是解密渠道密钥的唯一钥匙，**不在数据库里**。它丢失后 `secrets` 表中的所有渠道密钥都无法解密，必须逐个渠道重新录入。请把主密钥单独加密保存（密码管理器 / 离线介质），不要只存在部署主机上。
- **生产禁止开启模拟身份。** `AIW_DEV_MOCK_AUTH=true` 会让任何人都能以任意身份登录。生产模式下只要该开关为 `true`，服务**直接拒绝启动**并提示该项（`apps/server/src/config.ts`）。请保持 `false`。
- **首位管理员通过 CLI 提升。** 第一个访问者不会自动成为管理员。管理员本人先完成一次飞书登录，再由部署者在主机上执行提升命令。
- **飞书离职同步不在首版。** 系统不会感知员工离职。**管理员必须主动停用本地账号**（管理后台 → 成员 → 停用，或 `PATCH /api/v1/admin/users/:id`）。停用会立即撤销该用户全部会话、清除其节点租约并写审计。

---

## 3. 域名与反向代理

### 3.1 反代必须满足

| 要求 | 说明 |
| --- | --- |
| 保留 Host 头 | 服务端用 `PUBLIC_ORIGIN` 校验 `Origin` 与 Socket 握手来源 |
| 转发 `X-Forwarded-Proto` | 应用已开启 `trustProxy`，Cookie 的 `Secure` 依赖生产模式而非该头 |
| 支持 WebSocket 升级 | Socket.IO 走 `/socket.io`，需要 `Upgrade` / `Connection: upgrade` 头 |
| 上传体积上限 > 应用限制 | 反代限制应 ≥ `MAX_UPLOAD_MIB`（默认 20 MiB），建议 32 MiB |
| 请求体缓冲关闭 | 大图上传建议关闭代理缓冲，避免落盘双份 |
| 只开放应用入口 | 不要把 `db` 的 5432 或宿主机数据目录暴露出去 |

### 3.2 Nginx 参考配置

```nginx
server {
    listen 443 ssl http2;
    server_name workbench.example.com;

    client_max_body_size 32m;

    location /socket.io/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 300s;
    }
}
```

### 3.3 Caddy 参考配置

```caddyfile
workbench.example.com {
    reverse_proxy 127.0.0.1:8080 {
        header_up X-Forwarded-Proto {scheme}
    }
}
```

Caddy 默认支持 WebSocket，无需额外配置。

### 3.4 飞书回调登记

在飞书开放平台把下面的地址**原样**登记为回调 / 重定向地址：

```
https://<你的域名>/api/v1/auth/feishu/callback
```

服务端会从 `PUBLIC_ORIGIN` 推导该地址（`apps/server/src/auth/feishu.ts` 的 `authorizeUrl`），两端必须完全一致（协议、域名、路径、大小写）。内网域名必须在目标企业的飞书后台**实际验证通过**，不能只在本地测试。

---

## 4. 环境变量

模板见仓库根目录 `.env.example`（不含任何真实密钥）。

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `APP_VERSION` | 否 | `0.0.0-dev` | 镜像标签 / 版本号，会显示在就绪页与后台 |
| `PUBLIC_ORIGIN` | **是** | — | 外部 HTTPS 地址；**生产必须以 `https://` 开头**，否则拒绝启动；结尾斜杠会被去掉 |
| `APP_PORT` | 否 | `8080` | 应用监听端口；`compose.yaml` 中宿主与容器使用**同一端口**（`${APP_PORT}:${APP_PORT}`），改端口只需改这一处 |
| `APP_TIMEZONE` | 否 | `Asia/Shanghai` | 配额日界与界面时区 |
| `NODE_ENV` | **是** | — | 生产必须是 `production` |
| `FEISHU_APP_ID` | **是** | — | 企业自建应用 App ID |
| `FEISHU_APP_SECRET` | **是** | — | 企业自建应用 App Secret |
| `FEISHU_TENANT_KEY` | **是** | — | 企业标识；登录时校验，非本企业成员被拒绝 |
| `AIW_DEV_MOCK_AUTH` | 否 | `false` | 模拟身份开关；**生产必须为 `false`**，否则拒绝启动 |
| `POSTGRES_PASSWORD` | **是** | — | 数据库密码，由 `deploy/init.sh` 生成，并与 `DATABASE_URL` 保持一致 |
| `DATABASE_URL` | **是** | — | 例如 `postgres://aiw:<密码>@db:5432/aiw` |
| `SESSION_SECRET` | **是** | — | 会话令牌签名用；生产要求 ≥ 32 位且不得是示例值 |
| `PROVIDER_MASTER_KEY` | **是** | — | 渠道密钥主密钥，**base64 解码后必须正好 32 字节** |
| `KEY_ID` | 否 | `primary` | 主密钥标识，作为 AES-GCM 的 AAD |
| `DATA_ROOT` | 否 | `/data` | 图片卷在容器内的路径；宿主路径由 `deploy/init.sh` 决定 |
| `BACKUP_ROOT` | 否 | `/backups` | 备份根目录（宿主机侧路径） |
| `PROVIDER_ALLOWED_HOSTS` | **是** | — | 允许出站的供应商域名，逗号分隔，精确匹配主机名（不含端口） |
| `WORKER_CONCURRENCY` | 否 | `4` | Worker 全局并发；小主机调低 |
| `MAX_UPLOAD_MIB` | 否 | `20` | 单文件上传上限 |
| `LOG_LEVEL` | 否 | `info` | 可选 `silent`（Worker 不打印日志） |

**校验规则**（`apps/server/src/config.ts`）：任一必填缺失、示例值残留或格式错误，服务**拒绝启动**并逐条打印缺失项名称。生产还会额外拒绝：非 HTTPS 的 `PUBLIC_ORIGIN`、小于 32 位的 `SESSION_SECRET`、解码后不是 32 字节的 `PROVIDER_MASTER_KEY`、开启的 `AIW_DEV_MOCK_AUTH`。

**弱值检测**：值中包含 `change-me`、`changeme`、`example`、`secret`、`password`、`test` 之一即视为示例值，生产模式拒绝。

---

## 5. 初始化

```bash
# 在仓库根目录执行
sudo bash deploy/init.sh --public-origin https://workbench.example.com
```

脚本会：

1. 生成**独立随机密钥**：`SESSION_SECRET`（64 位十六进制）、`PROVIDER_MASTER_KEY`（base64 编码的 32 字节）、数据库密码（仅十六进制字符，可安全放进 `DATABASE_URL`）。
2. **不覆盖已有密钥**：若 `.env` 已存在且其中已有对应值，则原样保留，只补齐缺失项。可重复执行。
3. 创建数据目录与备份目录（`DATA_ROOT` / `BACKUP_ROOT`），权限收紧到仅属主可读写。
4. 生成 `.env`（权限 600），其中 `POSTGRES_PASSWORD` 与 `DATABASE_URL` 中的密码**绑定为同一个值**。
5. 把主密钥单独写入 `${BACKUP_ROOT}/master-key.txt`（权限 600），并提示你另行加密备份。

**可用参数**：

| 参数 | 说明 |
| --- | --- |
| `--public-origin <url>` | 写入 `PUBLIC_ORIGIN`（必须 https） |
| `--app-port <port>` | 写入 `APP_PORT`（默认 8080） |
| `--timezone <tz>` | 写入 `APP_TIMEZONE`（默认 `Asia/Shanghai`） |
| `--data-root <path>` | 宿主机数据目录（默认 `./data`） |
| `--backup-root <path>` | 宿主机备份目录（默认 `./backups`） |
| `--compose-dir <path>` | 存放 `.env` 的目录（默认脚本上级目录） |
| `--allowed-hosts <list>` | 写入 `PROVIDER_ALLOWED_HOSTS` |
| `--force` | 覆盖已有 `.env`（**会丢失已有密钥，请谨慎**） |

初始化完成后**手工补齐**：`FEISHU_APP_ID` / `FEISHU_APP_SECRET` / `FEISHU_TENANT_KEY` / `APP_VERSION`。

```bash
chmod 600 .env
$EDITOR .env
```

`.env` **不要提交到仓库**（`.gitignore` 已包含）。

---

## 6. 启动顺序

```bash
docker compose up -d
docker compose ps
```

`compose.yaml` 定义四个服务：

| 服务 | 镜像 / 命令 | 依赖 | 说明 |
| --- | --- | --- | --- |
| `db` | `postgres:17-alpine` | — | 健康检查 `pg_isready`；**不暴露端口**；数据在命名卷 `db-data` |
| `migrate` | 应用镜像 `node apps/server/dist/server.js migrate` | `db` healthy | 一次性容器；独占 `pg_advisory_lock`，成功退出码 0 |
| `app` | 应用镜像 `node apps/server/dist/server.js` | `db` healthy + `migrate` 成功退出 | 对外提供 REST、Socket.IO 与前端静态资源 |
| `worker` | 应用镜像 `node apps/worker/dist/worker.js` | `db` healthy + `migrate` 成功退出 | 领取任务、调用供应商、落库结算 |

**启动链**：`db` 健康 → `migrate` 执行（失败则 `app` / `worker` 不启动）→ `app` 与 `worker` 并行启动。

**手工执行迁移**（升级或排障时）：

```bash
docker compose run --rm migrate
```

输出形如 `{"applied":["0004_xxx.sql"],"version":"0004_xxx.sql"}`。迁移已应用过的版本不会重复执行。

迁移目录默认为容器内 `/app/packages/db/migrations`（镜像已包含该目录）；如需指向别处，设置环境变量 `AIW_MIGRATIONS_DIR`。

**重新提升首位管理员**：

```bash
# 先让管理员本人完成一次飞书登录，然后用其 tenant_key 与 open_id 提升
docker compose exec app node apps/server/dist/server.js cli promote-admin \
  --tenant <tenant_key> --open-id <open_id>
```

输出 `{"promoted":{"id":"…","display_name":"…"}}`，并写入一条 `admin.promote` 审计。若账号不存在会提示「未找到已登录的账号，请先让该用户登录一次」。

其他 CLI：

```bash
docker compose exec app node apps/server/dist/server.js cli create-dev-user --open-id dev1 --name 张三
docker compose exec app node apps/server/dist/server.js cli seed-dev --mock-base-url http://127.0.0.1:8790
```

---

## 7. 健康检查与巡检

| 端点 | 用途 | 期望 |
| --- | --- | --- |
| `GET /health/live` | 存活探针 | 200 `{ data: { ok: true, version } }` |
| `GET /health/ready` | 就绪探针 | 200（全部通过）或 503 |
| `GET /api/v1/admin/health` | 后台运维摘要 | 需管理员登录 |

`/health/ready` 检查三项：

| 检查项 | 含义 | 失败排查 |
| --- | --- | --- |
| `database` | `select 1` 成功 | 容器网络、密码、`DATABASE_URL` |
| `migrations` | 读取 `schema_migrations` 的最新版本 | 未迁移 → 执行 `docker compose run --rm migrate` |
| `storage` | 在 `DATA_ROOT` 写入并删除探针文件，并读取剩余空间 | 目录不存在、权限不足、磁盘满 |

`compose.yaml` 已把 `/health/ready` 配为 `app` 容器的健康检查。

**日常巡检项**（管理后台 → 系统）：

| 指标 | 正常值 | 异常处理 |
| --- | --- | --- |
| `workerAlive` | `true` | `false` 说明 Worker 心跳超过 45 秒未更新，检查 `worker` 容器日志 |
| `queueLength` | 接近 0 | 持续增长说明 Worker 处理不过来或已停止 |
| `oldestQueuedAgeSec` | 小 | 排队过久说明并发不足或供应商限流 |
| `diskWarning` | `ok` | `low` 清理旧备份；`critical` 会**暂停新上传与生成**（保留读取与管理） |
| `dataVolumeFreeBytes` | 充足 | 容量估算见下 |
| `migrationVersion` | 与目标镜像一致 | 不一致说明迁移未执行 |
| `activeJobs` | 与实际相符 | 长期不降说明任务卡住 |

**容量估算**（计划书第 10.2 节示例）：每天 500 张、每张含预览平均 4 MiB，30 天约 59 GiB，另计素材、数据库、临时文件与备份。

---

## 8. 备份

```bash
sudo bash deploy/backup.sh
```

脚本流程：

1. **进入维护模式**：把数据库设为只读（`ALTER DATABASE ... SET default_transaction_read_only = on`）并断开现有连接。这样所有写接口（命令、上传、新任务）立即失败，读取仍然可用。
2. **等待活动任务收尾**：轮询 `jobs` 表中处于活动状态的任务，等待其归零（超时后告警并继续）。
3. **暂停 Worker**：`docker compose stop worker`，避免备份期间领取新任务。
4. **导出数据库**：`pg_dump -Fc`（自定义格式）到备份目录。
5. **增量复制图片卷**：用 `rsync --link-dest`（无 rsync 时用 `cp -al` 硬链接）把 `DATA_ROOT` 复制到本次备份目录；未变化的文件与上一次备份共享 inode，因此历史备份**保持不变**（不可变）。复制完成后把本次备份目录设为只读。
6. **生成清单**：对备份目录内所有文件生成 `manifest.sha256`（SHA-256）与 `backup.json`（时间、迁移版本、文件数、体积）。
7. **解除维护**：恢复数据库可写并启动 Worker。

**失败处理**：脚本注册了 `trap`，任何步骤失败都会**解除维护模式并启动 Worker**，同时输出告警并以非零码退出。

**脚本运行位置**：`deploy/` 下的脚本**在宿主机上运行**（镜像中不包含该目录），需要宿主机上有 `bash`、`docker compose`、`pg_dump`/`pg_restore`（镜像内已装 `postgresql-client`，宿主机若无请自行安装）以及 `rsync`（可选，缺失时脚本退化为硬链接复制）。

**重要**：

- **数据库目录不进同步工具。** 备份只包含 `pg_dump` 的逻辑导出与图片卷的副本。PostgreSQL 的数据目录**绝不能**放进 OneDrive / Nextcloud / 坚果云 / rsync 之类的同步工具，否则 WAL 与数据文件会被破坏。
- **主密钥不在备份里。** `PROVIDER_MASTER_KEY` 单独加密保管；恢复时必须手工装回（见下一节）。
- 建议每日低峰备份一次，保留 7 日、4 周，至少一份异机。

**备份目录结构**：

```
<BACKUP_ROOT>/2026-01-01T02-00-00Z/
├─ db.dump              # pg_dump -Fc 自定义格式
├─ files/               # 图片卷副本（DATA_ROOT 内容）
├─ manifest.sha256      # 每个文件的 SHA-256
└─ backup.json          # 元数据：时间、迁移版本、文件数、字节数
```

---

## 9. 恢复

```bash
# 恢复到全新空库与空卷；不触碰生产库
sudo bash deploy/restore.sh --backup <备份目录> --data-root /srv/aiw-restore/data
```

脚本会：

1. 创建**全新空数据库** `aiw_restore_<时间戳>` 并恢复到其中；
2. 把备份的 `files/` 复制到**全新空目录**（要求目标目录为空）；
3. 校验 `manifest.sha256`；
4. 核对**版本引用**：逐条检查 `versions` 引用的文件在磁盘上确实存在（原图、缩略图），并统计版本、节点、边、任务数量；
5. 输出切换建议与**主密钥需另行恢复**的提示。

**恢复后必做**：

```bash
# 1) 装回匹配配置与主密钥（.env 中的 PROVIDER_MASTER_KEY 必须与备份时一致）
# 2) 指向新库与新卷后启动
docker compose up -d
```

**恢复环境的安全要求**：

- 隔离环境**禁止**向真实供应商发请求；把已外发未完成的任务转为待核对（`unknown`），由管理员逐条处理。
- 通过**抽样下载**（`deploy/verify.sh`）与**双人编辑**验证后再切流。
- 目标 RPO 24 小时；RTO 由实际容量演练记录（**当前尚无实测数据**）。

---

## 10. 校验备份

```bash
sudo bash deploy/verify.sh                    # 校验最新一份备份
sudo bash deploy/verify.sh --backup <目录> --sample 20
```

脚本会：

1. 读取 `manifest.sha256` 并**逐文件**重算 SHA-256，与清单比对；
2. **抽样下载**：随机抽取若干文件完整读取并重新计算摘要（检验真实可读性，而不只是清单匹配）；
3. 用 `pg_restore --list` 校验数据库转储的结构完整性；
4. 统计并**输出恢复耗时**（数据库恢复 + 文件回填两个阶段的实测秒数）；
5. 打印校验结论（通过 / 不通过）与失败明细。

`--sample N` 控制抽样数量，`--with-restore` 会额外把数据库真实恢复到临时库并测量耗时。

---

## 11. 升级

```bash
sudo bash deploy/backup.sh          # 1. 先备份
docker compose pull                  # 2. 拉取新镜像（或 docker compose build）
docker compose up -d                # 3. migrate 自动执行，然后 app / worker 启动
```

**顺序要求**：先迁移后启动。`migrate` 容器会先执行并成功退出，`app` 与 `worker` 才启动。

**升级后冒烟测试**：

| 检查 | 方法 |
| --- | --- |
| 登录 | 用真实飞书账号走一遍授权 |
| 取图 | 打开一个含历史图片的项目，确认缩略图与大图正常 |
| 创建 | 新建项目、创建素材节点 |
| 模拟生成 | 用 mock 渠道跑一次生成，确认版本入库 |
| 广播 | 两个浏览器同时打开同一项目，确认对方的位置与修改可见 |
| 迁移版本 | `GET /api/v1/admin/health` 的 `migrationVersion` 与目标一致 |

**回滚**：

- **兼容迁移**（只新增列 / 表）：直接回滚镜像即可 ——

  ```bash
  docker compose down
  # 把 .env 中的 AIW_IMAGE 改回上一个标签
  docker compose up -d
  ```

- **不兼容迁移**：必须恢复配套的数据库与图片卷（`deploy/restore.sh`）。**禁止直接降级运行**，也**禁止把删除卷当作常规升级步骤**。

---

## 12. 常见故障

| 症状 | 原因 | 处理 |
| --- | --- | --- |
| `app` 启动即退出，日志列出缺失配置 | `.env` 不完整或用了示例值 | 按日志逐项补齐；生产要求 `PUBLIC_ORIGIN` 为 HTTPS、`SESSION_SECRET` ≥ 32 位、`PROVIDER_MASTER_KEY` 解码后 32 字节 |
| 启动日志提示「生产模式禁止开启模拟身份」 | `AIW_DEV_MOCK_AUTH=true` | 改为 `false` |
| `migrate` 反复失败 | 数据库未就绪、锁未释放、迁移 SQL 报错 | `docker compose logs migrate`；`ALTER DATABASE aiw RESET default_transaction_read_only;` 检查是否被遗留的维护模式锁住 |
| `app` 反复重启 | 数据库不可达 / 迁移未完成 | `docker compose ps`；`/health/ready` 看 `data.checks` |
| 登录页显示「飞书登录未配置」 | `FEISHU_*` 缺失 | 补齐三项并重启；`GET /api/v1/auth/status` 的 `missing` 会列出 |
| 飞书授权后跳回登录页并提示「不属于本企业」 | `FEISHU_TENANT_KEY` 与实际不符 | 用真实租户的 `tenant_key` 覆盖 |
| 飞书回调报「授权请求与当前浏览器不匹配」 | state 的浏览器绑定不匹配（换了网络 / IP 变化） | 重新发起登录 |
| 任务一直 `queued` | Worker 未运行或并发被限 | 看 `worker` 容器日志与 `admin/health` 的 `workerAlive` / `queueLength` / `oldestQueuedAgeSec` |
| 任务 `unknown` | 外发后失联 / 5xx / 超时 | **不要重跑**。管理员在后台「任务」中核对后标记成功 / 失败 / 放弃 |
| 任务 `failed`，错误分类 `auth` | 渠道密钥错误 | 后台更新密钥并「测试连接」 |
| 任务 `failed`，错误分类 `invalidParams` | 参数与模型能力不匹配 | 检查模型能力配置与尺寸 / 质量档位 |
| 任务 `failed`，错误分类 `noImage` | 上游只返回文字或没有图片 | 检查提示词与模型；必要时更换模型 |
| 生成报「目标域名不在允许列表」 | `PROVIDER_ALLOWED_HOSTS` 未包含该域名 | 补上主机名（不含端口）并重启 |
| 生成报「服务地址必须使用 HTTPS」 | 渠道地址用了 http | 改为 https；生产不允许 http 与本机地址 |
| 上传返回 413 | 超过 `MAX_UPLOAD_MIB` | 压缩图片或调高上限（同时调大反代的 `client_max_body_size`） |
| 上传返回 422「无法解码该文件」 | 非 PNG / JPEG / WebP，或动画、多页、SVG | 转换格式后重试 |
| 画布提示「节点正由 XXX 编辑」 | 他人持有租约 | 等待租约到期（30 秒）或联系持锁人；你的草稿会保留 |
| 画布提示「对象已被他人修改」 | `expectedRevs` 不匹配 | 在冲突对话框选择「保留远端 / 复制我的草稿 / 另建节点」 |
| 事件补拉返回 409 | 落后太多，需重置 | 客户端会自动重载快照；手动处理时重新打开项目 |
| 磁盘告警 `critical` | 剩余 < 5% | 清理旧备份或扩容；此时新上传与生成已暂停，读取与管理仍可用 |
| 后台「最近备份」一直为空 | `system_state.lastBackup` 从未被写入 | 记录你的备份时间；或后续补写入逻辑 |
| 恢复后渠道密钥无法解密 | 主密钥未装回或不一致 | 装回备份时使用的**同一个** `PROVIDER_MASTER_KEY`；无法找回则逐个渠道重新录入 |

---

## 13. 安全清单

- [ ] `db` 端口未暴露到宿主机 / 公网；数据目录不在同步工具中。
- [ ] `AIW_DEV_MOCK_AUTH=false`，且 `NODE_ENV=production`。
- [ ] `PUBLIC_ORIGIN` 为 HTTPS，反代保留 Host、支持 WebSocket。
- [ ] `SESSION_SECRET` 与 `PROVIDER_MASTER_KEY` 为独立随机值，未使用示例值。
- [ ] **主密钥已单独加密备份**（不在数据库、不只在部署主机）。
- [ ] `.env` 权限 600，未提交仓库。
- [ ] `PROVIDER_ALLOWED_HOSTS` 只包含实际需要的供应商域名。
- [ ] 首位管理员已通过 CLI 提升，且**不依赖**「第一个访问者自动成为管理员」。
- [ ] 已知悉**飞书离职同步不在首版**，离职人员由管理员主动停用本地账号。
- [ ] 每日备份 + 至少一份异机副本；已至少完成一次**独立目录恢复演练**并记录耗时。
- [ ] 已确认哪些能力**尚未真实联调**（飞书真实登录、两种真实图像协议、真实备份恢复演练），并在发布说明首页列出。