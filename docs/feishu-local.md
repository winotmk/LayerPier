# LayerPier 局域网与飞书登录

## 在已部署的工作台中配置

1. 在服务器本机打开 [LayerPier 飞书设置](http://127.0.0.1:5173/admin?tab=feishu)，使用管理员账号登录。示例使用本机端口 5173，其他部署请按实际地址访问。进入「管理后台 → 飞书登录」后复制重定向 URL。请在本机回环地址输入密钥，局域网 HTTP 传输没有加密。
2. 打开 [飞书开发者后台](https://open.feishu.cn/app)，在现有企业创建或选择**企业自建应用**。在「凭证与基础信息」获取 **App ID** 和 **App Secret**。在「开发配置 → 安全设置 → 重定向 URL」添加上一步复制的完整地址。若要从飞书工作台进入，添加网页应用能力，主页填写局域网工作台地址。设置可用范围、创建版本并发布，按企业要求完成审批。
3. 打开 [飞书 API 调试台 · 获取用户信息](https://open.feishu.cn/api-explorer?project=authen&resource=user_info&apiName=get&version=v1)。若未自动选中，搜索「获取用户信息」，选择 `GET /open-apis/authen/v1/user_info`。选同一应用，在调试台使用目标企业账号授权获取 **user_access_token**，发送请求。将结果里的 **data.tenant_key** 填入 Tenant Key。无需把访问令牌复制给 LayerPier。
4. 回到 LayerPier，填入这三项，点「验证凭证并启用」。保存即生效。用隐私窗口打开 工作台登录页（`/login`），点「使用飞书授权登录」，确认回到项目列表。凭证验证会检查 App ID 和 App Secret，企业和回调地址在实际登录时验证。

重定向 URL 示例，请将站点地址替换为部署时的 `PUBLIC_ORIGIN`

```text
https://layerpier.example.com/api/v1/auth/feishu/callback
```

[重定向地址规则](https://open.feishu.cn/document/uYjL24iN/uYjN3QjL2YzN04iN2cDN) · [获取用户信息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/authen-v1/user_info/get) · [网页授权](https://open.feishu.cn/document/common-capabilities/sso/api/obtain-oauth-code) · [OAuth v3 换取令牌](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/get-user-access-token-v3)

## 登录和数据

- 本地账号由管理员配置。不同设备选同一账号、输入同一登录码，即可打开同一份已保存项目。离线草稿和视口位置仍跟随设备。每个账号都可以使用已发布的付费模型，请只向可信人员提供对应登录码。
- 飞书和本地账号可同时使用。首次飞书登录创建独立普通成员，不会自动看到模拟账号的私人画布。管理员可在「成员」中设置权限。暂停飞书登录不删除凭证，也不影响本地账号。
- 使用下方局域网模板时，两个外部卷和图片目录会在重建容器后保留。请单独备份数据库、密钥卷和图片目录。

| 位置 | 内容 |
| --- | --- |
| `layerpier-local_postgres` | 项目、用户、模型、每个账号的默认模型、飞书配置、加密的 App Secret 及渠道 API 密钥 |
| `layerpier-local_credentials` | 解密主密钥和本地登录码校验值，应用以只读方式挂载 |
| `data/images` | 上传素材、生成原图及预览文件 |
| `data/local` | 启停脚本、部署配置和本机明文登录码，请妥善保管 |

## 局域网部署模板

已有安装请保留自己的配置、卷和登录码。仓库中的 [Windows 部署模板](../deploy/lan/) 不含用户数据和凭证，仅适用于受信任的内网。新部署需要先完成以下准备。

1. 将模板目录中的五个文件复制到仓库的 `data/local/`，创建 `data/images/`。在 `data/local/.env` 设置 `NODE_ENV=development`、`AIW_DEV_MOCK_AUTH=true`、`LAN_ADDRESS`（服务器局域网 IPv4 地址）、`PUBLIC_ORIGIN=http://<局域网地址>:5173`、`AIW_ADDITIONAL_ORIGINS=http://127.0.0.1:5173,http://localhost:5173`、`APP_PORT=8080`、`DATA_ROOT=/data`。生成独立随机值作为 `SESSION_SECRET` 和 `POSTGRES_PASSWORD`，按实际密码填写 `DATABASE_URL=postgres://aiw:<密码>@db:5432/aiw`。
2. 准备表中两个外部 Docker 卷。在凭证卷根目录保存 `master`（32 字节随机值的 Base64 编码）和 `accounts.json`（JSON 数组，每项包含 `openId`、`label`、`codeHash`）。为各账号生成独立的高强度随机登录码，将登录码的 SHA-256 小写十六进制摘要作为 `codeHash`。登录码原文单独保管。已有安装必须沿用原主密钥。
3. 在同一份 `.env` 设置 `PROVIDER_MASTER_KEY_FILE=/run/layerpier/master` 和 `AIW_DEV_ACCOUNTS_FILE=/run/layerpier/accounts.json`。从项目根目录运行 `docker compose --env-file data/local/.env -f data/local/compose.yaml build migrate`，再运行 `data/local/Start-LayerPier.cmd`。已有镜像可直接用启动脚本，停止使用 `Stop-LayerPier.cmd`。
4. 首次部署请用选定的主账号模拟登录一次，再在服务器执行下方命令。将 `dev-user` 替换为你配置的主账号 ID，刷新工作台后即可配置飞书。

```powershell
docker compose --env-file data/local/.env -f data/local/compose.yaml exec -T db psql -U aiw -d aiw -c "UPDATE users SET platform_role='admin' WHERE tenant_key='dev-tenant' AND app_id='app' AND open_id='dev-user' RETURNING open_id"
```

## 如果登录失败

- 其他设备需能访问 局域网工作台。建议在路由器保留此设备的地址。若 IP 变化，更新 `data/local/.env` 的 `LAN_ADDRESS` 和 `PUBLIC_ORIGIN`，重新运行启动脚本，并同步修改飞书的重定向 URL 和主页。
- 若企业策略拒绝局域网 HTTP 回调，请通过可信的 HTTPS 反向代理提供工作台并保留 Host 和 WebSocket，更新 `PUBLIC_ORIGIN`，重新运行启动脚本，按设置页显示的新地址重新登记。不要把本地调试部署直接暴露到公网。
- 遇到企业不符，请重新核对 `data.tenant_key`。遇到授权过期，请在同一浏览器重新发起登录，五分钟内完成。
