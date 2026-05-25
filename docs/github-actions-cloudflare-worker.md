# GitHub Actions 部署 Cloudflare Worker

本项目已经提供 `.github/workflows/deploy-cloudflare-worker.yml`。推送到 `main` 分支，或在 GitHub Actions 页面手动执行 `Deploy Cloudflare Worker`，会自动完成：

1. 安装依赖。
2. 执行 `npm run typecheck`。
3. 执行 `npm run typecheck:worker`。
4. 执行 `npm test`。
5. 执行 `npm run lint`。
6. 执行 `npm run build`。
7. 根据 GitHub Secrets / Variables 生成临时 `wrangler.toml` 和 `.cloudflare-secrets.json`。
8. 执行 `cloudflare/schema.sql` 初始化远端 D1 表。
9. 使用 Wrangler 部署 Cloudflare Worker，并把运行时密钥同步到 Worker Secrets。

> 注意：`.cloudflare-secrets.json` 只在 CI 运行时临时生成，workflow 最后会删除。不要把真实 token、webhook secret、OpenClaw token 写进仓库文件。

## 1. 先创建 Cloudflare 资源

在本机登录 Cloudflare：

```bash
npx wrangler login
```

创建 D1：

```bash
npx wrangler d1 create multica-weixin
```

命令输出里会出现类似：

```toml
[[d1_databases]]
binding = "DB"
database_name = "multica-weixin"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

把 `database_id` 记下来，后面填到 GitHub Variable `CF_D1_DATABASE_ID`。

创建 KV：

```bash
npx wrangler kv namespace create DEDUP_KV
```

命令输出里会出现 KV namespace `id`，后面填到 GitHub Variable `CF_KV_NAMESPACE_ID`。

创建 R2 bucket：

```bash
npx wrangler r2 bucket create multica-weixin-payloads
```

R2 这里需要的是 bucket 名称，后面填到 GitHub Variable `CF_R2_BUCKET_NAME`；如果使用默认名称 `multica-weixin-payloads`，可以不填。

## 2. 创建 Cloudflare API Token

进入 Cloudflare Dashboard：

```text
My Profile -> API Tokens -> Create Token -> Custom token
```

建议 token 名称：

```text
github-actions-multica-weixin
```

推荐最小权限：

| 权限组 | 权限 | 用途 |
| --- | --- | --- |
| Account / Workers Scripts | Edit | 部署 Worker 脚本和 Worker Secrets。 |
| Account / D1 | Edit | 执行 `wrangler d1 execute --remote` 初始化或更新 schema。 |
| Account / Workers KV Storage | Edit | 绑定并访问 KV namespace。 |
| Account / Workers R2 Storage | Edit | 绑定并访问 R2 bucket。 |
| Account / Account Settings | Read | 让 Wrangler 读取账号级基础信息。 |

资源范围选择当前 Cloudflare Account。创建后 Cloudflare 只会显示一次 token secret，把它立刻填入 GitHub Secret `CLOUDFLARE_API_TOKEN`。

如果后续要给 Worker 绑定自定义域名或 route，再额外给 token 增加对应 Zone 的 `Workers Routes: Edit`；当前 workflow 不需要这个权限。

## 3. GitHub Secrets

进入 GitHub 仓库：

```text
Settings -> Secrets and variables -> Actions -> Secrets -> New repository secret
```

必须创建：

| Secret 名称 | 是否必填 | 如何获得或创建 | 说明 |
| --- | --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | 必填 | Cloudflare Dashboard -> Workers & Pages -> Account details -> Account ID，或 Account Home 账号菜单里复制 Account ID。 | Wrangler 部署目标账号。 |
| `CLOUDFLARE_API_TOKEN` | 必填 | 按上一节创建 Cloudflare API Token，复制 token secret。 | 给 GitHub Actions 调用 Cloudflare API。不要使用 Global API Key。 |
| `ADMIN_TOKEN` | 必填 | 自己生成一串高强度随机值，例如 `openssl rand -hex 32`。 | Worker 管理接口 Bearer token，例如 `/admin/bindings`。 |
| `WEBHOOK_SHARED_SECRET` | 必填 | 自己生成一串高强度随机值，例如 `openssl rand -hex 32`。 | Multica webhook 的 Bearer secret 或 HMAC secret。Multica 侧也要配置同一个值。 |
| `OPENCLAW_HTTP_TOKEN` | 可选 | 如果你的 OpenClaw Gateway / sidecar 发送接口要求 Bearer token，就填它要求的 token；如果发送接口不鉴权，可不创建。 | Worker 转发到 OpenClaw HTTP 发送接口时会作为 `Authorization: Bearer <token>`。 |

Windows PowerShell 生成随机 secret：

```powershell
[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLower()
```

## 4. GitHub Variables

进入 GitHub 仓库：

```text
Settings -> Secrets and variables -> Actions -> Variables -> New repository variable
```

必须创建：

| Variable 名称 | 是否必填 | 推荐值 / 来源 | 说明 |
| --- | --- | --- | --- |
| `CF_D1_DATABASE_ID` | 必填 | `npx wrangler d1 create multica-weixin` 输出的 `database_id`。 | D1 绑定 ID。 |
| `CF_KV_NAMESPACE_ID` | 必填 | `npx wrangler kv namespace create DEDUP_KV` 输出的 `id`。 | KV 绑定 ID。 |
| `OPENCLAW_HTTP_URL` | 必填 | 你的 OpenClaw Gateway / sidecar HTTPS 发送接口，例如 `https://openclaw.example.com/openclaw/send`。 | Worker 收到 Multica webhook 后会 POST 到这个地址。 |

可选创建；不创建时 workflow 会使用默认值：

| Variable 名称 | 默认值 | 什么时候需要改 |
| --- | --- | --- |
| `CF_WORKER_NAME` | `multica-weixin` | 想部署成其他 Worker 名称。 |
| `CF_D1_DATABASE_NAME` | `multica-weixin` | D1 database name 不是默认值。必须和创建 D1 时的名字一致。 |
| `CF_R2_BUCKET_NAME` | `multica-weixin-payloads` | R2 bucket 不是默认名称。 |
| `OPENCLAW_HTTP_FORMAT` | `generic` | OpenClaw 发送接口如果需要 `@tencent-weixin/openclaw-weixin` 的 `sendmessage` 形状，改成 `weixin-sendmessage`。只允许 `generic` 或 `weixin-sendmessage`。 |
| `DELIVERY_TEXT_CHUNK_CHARS` | `3000` | 微信或 OpenClaw 单条消息限制更小时调小。 |
| `DELIVERY_MAX_CHUNKS` | `20` | 想限制一次 webhook 最多拆成多少条微信消息时修改。 |
| `R2_ARCHIVE_THRESHOLD_BYTES` | `65536` | 大 payload 超过多少字节后归档到 R2。 |

## 5. OpenClaw HTTP 地址要求

Cloudflare Worker 不能直接运行本机 `openclaw` CLI，也不能直接保存微信登录态。你需要有一个公网可访问的 OpenClaw Gateway 或 sidecar HTTP 接口，负责使用已经登录的 `@tencent-weixin/openclaw-weixin` 状态发送微信消息。

`OPENCLAW_HTTP_FORMAT=generic` 时，Worker 会发送：

```json
{
  "source": "multica-weixin",
  "channel": "openclaw-weixin",
  "account_id": "optional",
  "peer_id": "wechat-peer-id",
  "context_token": "optional",
  "binding_id": "team-a",
  "event_type": "task:progress",
  "text": "Multica 任务进度...",
  "payload": {}
}
```

`OPENCLAW_HTTP_FORMAT=weixin-sendmessage` 时，Worker 会发送：

```json
{
  "msg": {
    "to_user_id": "wechat-peer-id",
    "context_token": "optional",
    "item_list": [
      {
        "type": 1,
        "text_item": {
          "text": "Multica 任务进度..."
        }
      }
    ]
  }
}
```

## 6. 首次部署

把代码推送到 GitHub 的 `main` 分支：

```bash
git push origin main
```

或者在 GitHub：

```text
Actions -> Deploy Cloudflare Worker -> Run workflow
```

部署成功后，先检查健康接口：

```bash
curl https://<你的-worker>.<你的-account>.workers.dev/healthz
```

再创建绑定：

```bash
curl -X PUT https://<你的-worker>.<你的-account>.workers.dev/admin/bindings/team-a \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Team A",
    "enabled": true,
    "targets": [
      {
        "id": "wx-admin-1",
        "channel": "openclaw-weixin",
        "peerId": "wechat-peer-id"
      }
    ]
  }'
```

Multica webhook URL 配置为：

```text
https://<你的-worker>.<你的-account>.workers.dev/webhooks/multica/team-a
```

签名方式二选一：

```http
Authorization: Bearer <WEBHOOK_SHARED_SECRET>
```

或：

```http
X-Hub-Signature-256: sha256=<hmac_sha256(raw_body, WEBHOOK_SHARED_SECRET)>
```

## 7. 本地部署和 CI 部署的关系

- 本地部署：复制 `wrangler.toml.example` 为 `wrangler.toml`，手动填 D1 / KV / R2 信息，然后执行 `npx wrangler deploy --config wrangler.toml`。
- GitHub Actions 部署：不需要提交真实 `wrangler.toml`，CI 会从 GitHub Variables 动态生成。
- 运行时 secret 不放在 `wrangler.toml`，由 GitHub Secrets 生成临时 `.cloudflare-secrets.json`，再通过 `wrangler deploy --secrets-file` 上传。

## 8. 常见失败

`Missing required GitHub secrets or variables`

检查 GitHub Secrets / Variables 名称是否完全一致，尤其是 `CF_D1_DATABASE_ID`、`CF_KV_NAMESPACE_ID`、`OPENCLAW_HTTP_URL`。

`Authentication error`

检查 `CLOUDFLARE_ACCOUNT_ID` 是否属于当前账号，`CLOUDFLARE_API_TOKEN` 是否复制的是 token secret，不是 token 名称；确认 token 权限包含 Workers Scripts、D1、Workers KV Storage、Workers R2 Storage。

`no such table: bindings`

说明 D1 schema 没初始化成功。重新运行 workflow，或本机执行：

```bash
npx wrangler d1 execute multica-weixin --remote --file cloudflare/schema.sql
```

`OpenClaw delivery failed`

检查 `OPENCLAW_HTTP_URL` 是否公网可访问；如果发送接口要求鉴权，确认 GitHub Secret `OPENCLAW_HTTP_TOKEN` 已创建，并且接口接受 `Authorization: Bearer <token>`。

## 9. 官方文档参考

- [Cloudflare Workers GitHub Actions](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)
- [Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/)
- [D1 Wrangler commands](https://developers.cloudflare.com/d1/wrangler-commands/)
- [KV Wrangler commands](https://developers.cloudflare.com/kv/reference/kv-commands/)
- [R2 Wrangler commands](https://developers.cloudflare.com/r2/reference/wrangler-commands/)
- [Find Cloudflare account and zone IDs](https://developers.cloudflare.com/fundamentals/setup/find-account-and-zone-ids/)
- [Create Cloudflare API tokens](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)
- [GitHub Actions secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)
- [GitHub Actions variables](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-variables)
