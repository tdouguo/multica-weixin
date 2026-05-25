# multica-weixin

`multica-weixin` 是一个可部署的桥接中间件，用来把 Multica 的 webhook / WebSocket 实时事件转发到 OpenClaw 微信渠道。

边界设计：

- 微信登录、多微信账号、扫码、凭证持久化由 OpenClaw 和 `@tencent-weixin/openclaw-weixin` 负责。
- 本服务只保存业务绑定：`bindingId -> 多个 OpenClaw 微信目标`。
- Multica webhook 入口支持 Bearer secret 或 GitHub 风格 `X-Hub-Signature-256` HMAC。
- Multica WebSocket 进度转发可选启用，令牌通过环境变量读取，不写入绑定文件。

## 1. 准备 OpenClaw 微信渠道

推荐先在部署 OpenClaw Gateway 的同一机器或容器里完成微信插件安装和登录：

```bash
npx -y @tencent-weixin/openclaw-weixin-cli install
openclaw channels login --channel openclaw-weixin
openclaw gateway restart
```

如果要绑定多个微信号，多执行几次登录命令：

```bash
openclaw channels login --channel openclaw-weixin
```

多个微信号同时登录时，建议打开账号级会话隔离：

```bash
openclaw config set session.dmScope per-account-channel-peer
```

## 2. 配置本服务

复制环境变量：

```bash
cp .env.example .env
```

最少需要改：

```env
ADMIN_TOKEN=一串很长的管理令牌
USER_TOKENS_JSON=[{"id":"user-a","name":"User A","token":"另一串很长的用户令牌"}]
WEBHOOK_SHARED_SECRET=一串很长的 webhook secret
JSON_BODY_LIMIT=256kb
DELIVERY_TEXT_CHUNK_CHARS=3000
DELIVERY_MAX_CHUNKS=20
OPENCLAW_SEND_MODE=http
OPENCLAW_HTTP_URL=http://127.0.0.1:5522/openclaw/send
OPENCLAW_HTTP_FORMAT=generic
```

`OPENCLAW_SEND_MODE` 有三种：

- `http`：把消息 POST 给你配置的 OpenClaw/Gateway/侧车发送接口。
- `command`：执行本机命令模板，适合部署机已有可用 `openclaw` CLI 的场景。
- `noop`：只写日志，适合先打通 Multica webhook 和绑定管理。

命令模式不走 shell，使用 JSON argv 数组，避免把消息文本拼进 shell：

```env
OPENCLAW_SEND_MODE=command
OPENCLAW_COMMAND_JSON=["openclaw","channels","send","--channel","{{channel}}","--to","{{peerId}}","--text","{{text}}"]
```

注意：OpenClaw 当前 CLI 的出站发送命令需要按你实际安装版本确认。如果你的 Gateway 暴露了 HTTP 发送接口，优先用 `http` 模式。

控制台权限：

- 管理员使用 `ADMIN_TOKEN` 登录控制台，可以查看所有绑定和任务。
- 普通用户使用 `USER_TOKENS_JSON` 中配置的 token 登录，只能看到绑定或任务里 `assignedUserIds` 包含自己的内容。
- token 只通过 `Authorization: Bearer ...` 传给服务端；控制台前端不会把 token 写入浏览器持久化存储。

大消息处理：

- `JSON_BODY_LIMIT` 控制本服务能接受的单个 webhook JSON 请求体大小，默认 `256kb`。超过后返回 JSON 格式 `413 payload too large`，不会进入投递。
- `DELIVERY_TEXT_CHUNK_CHARS` 控制每条发给 OpenClaw/微信的文本字符数，默认 `3000`。
- `DELIVERY_MAX_CHUNKS` 控制单个事件最多拆成多少条消息，默认 `20`；超过后最后一片会带 `...[truncated]`，避免一次超大事件刷屏。
- 如果 Multica 或上游系统能直接把大 payload 拆成多个 webhook 请求，建议每片都带稳定的 `Idempotency-Key` / `X-Multica-Delivery`，避免重试时重复推送。

## 3. 启动

本机：

```bash
npm install
npm run build
npm start
```

Docker：

```bash
docker compose -f docker-compose.example.yml up -d --build
```

健康检查：

```bash
curl http://127.0.0.1:8787/healthz
```

网页控制台：

```text
http://127.0.0.1:8787/console
```

控制台消息规则：

- 直接发送普通文本：创建一个新任务。
- 以 `@taskid` 开头发送：追加到已有任务，例如 `@task-lx9abc-123456 补充上下文`。
- 每个任务创建或追加后的回复都会在末尾带 `@taskid`，便于复制后继续追加。

## 3.1 部署到 Cloudflare Worker

Cloudflare Worker 版是独立入口，适合边缘接收 webhook，再通过 HTTP 转发到已经登录微信的 OpenClaw Gateway/sidecar。

Worker 版使用：

- D1：保存 `bindingId -> targets` 绑定。
- KV：短期去重，避免 webhook 重试重复推送。
- R2：归档大 payload，微信消息里只带归档 key 和摘要。

Worker 版不直接运行 `@tencent-weixin/openclaw-weixin` 登录流程，也不执行本机 `openclaw` CLI。微信扫码登录和凭据状态仍然在服务器、容器或 OpenClaw Gateway 侧车里完成。

准备配置：

```bash
cp wrangler.toml.example wrangler.toml
npx wrangler d1 create multica-weixin
npx wrangler kv namespace create DEDUP_KV
npx wrangler r2 bucket create multica-weixin-payloads
```

把生成的 D1/KV/R2 id 填回 `wrangler.toml`，然后初始化 D1 表：

```bash
npx wrangler d1 execute multica-weixin --file=cloudflare/schema.sql
```

设置密钥：

```bash
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put WEBHOOK_SHARED_SECRET
npx wrangler secret put OPENCLAW_HTTP_TOKEN
```

部署：

```bash
npm run typecheck:worker
npx wrangler deploy --config wrangler.toml
```

Cloudflare 版支持的接口：

- `GET /healthz`
- `GET /admin/bindings`
- `PUT /admin/bindings/:bindingId`
- `DELETE /admin/bindings/:bindingId`
- `POST /webhooks/multica/:bindingId`

Cloudflare 版不支持服务器版的 `command` 投递模式，也不建议在普通 Worker 里维持 Multica WebSocket 长连接桥。实时 WebSocket 桥建议继续跑服务器版；如果后续一定要边缘化，需要单独用 Durable Objects 做连接和状态管理。

GitHub Actions 自动部署方案见 [docs/github-actions-cloudflare-worker.md](docs/github-actions-cloudflare-worker.md)。推送到 `main` 后会自动校验、初始化 D1 schema 并部署 Worker；文档里列出了每个 GitHub Secret / Variable 的创建方式和来源。

## 4. 创建绑定

一个绑定可以对应多个微信目标：

```bash
curl -X PUT http://127.0.0.1:8787/admin/bindings/team-a \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Team A",
    "enabled": true,
    "assignedUserIds": ["user-a"],
    "targets": [
      {
        "id": "wx-admin-1",
        "channel": "openclaw-weixin",
        "accountId": "optional-openclaw-account-id",
        "peerId": "wechat-peer-id-or-user-id",
        "contextToken": "optional-context-token"
      },
      {
        "id": "wx-admin-2",
        "channel": "openclaw-weixin",
        "peerId": "another-wechat-peer-id"
      }
    ]
  }'
```

后续临时加一个微信接收方：

```bash
curl -X POST http://127.0.0.1:8787/admin/bindings/team-a/targets \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "id": "wx-owner",
    "channel": "openclaw-weixin",
    "peerId": "wechat-peer-id"
  }'
```

业务绑定和微信登录是两层：

- 微信账号登录：用 `openclaw channels login --channel openclaw-weixin`。
- 某个 Multica 事件推给哪些微信：用本服务的 `/admin/bindings/*/targets` 管理。

## 5. 配置 Multica webhook

在 Multica 或外部系统里把 webhook URL 指向：

```text
https://你的域名/webhooks/multica/team-a
```

签名方式二选一：

```http
Authorization: Bearer <WEBHOOK_SHARED_SECRET>
```

或：

```http
X-Hub-Signature-256: sha256=<hmac_sha256(raw_body, WEBHOOK_SHARED_SECRET)>
```

请求体可以是 Multica 风格事件包：

```json
{
  "event": "task:progress",
  "eventPayload": {
    "task_id": "task-123",
    "issue_id": "issue-456",
    "summary": "Running tests",
    "step": 1,
    "total": 2
  }
}
```

也可以是普通 JSON，本服务会按 `event` / `type` / `webhook.received` 推断事件名。

## 6. 启用 Multica WebSocket 实时进度

如果你要实时转发 Multica 的任务进度，在绑定里增加 `multica` 配置：

```bash
curl -X PUT http://127.0.0.1:8787/admin/bindings/team-a \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Team A",
    "enabled": true,
    "targets": [
      { "id": "wx-admin-1", "channel": "openclaw-weixin", "peerId": "wechat-peer-id" }
    ],
    "multica": {
      "wsUrl": "ws://127.0.0.1:8080/ws",
      "workspaceSlug": "team-a",
      "tokenEnv": "MULTICA_PAT_TEAM_A",
      "eventTypes": ["task:queued", "task:running", "task:progress", "task:completed", "task:failed", "task:cancelled"]
    }
  }'
```

然后在 `.env` 或部署平台里设置：

```env
MULTICA_PAT_TEAM_A=mul_xxx
```

令牌不会写入 `data/bindings.json`，绑定文件只保存 `tokenEnv` 名称。

## 7. 测试推送

```bash
curl -X POST http://127.0.0.1:8787/admin/bindings/team-a/test \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"type":"task:progress","payload":{"task_id":"demo","summary":"hello","step":1,"total":1}}'
```

## 8. OpenClaw HTTP 适配格式

`OPENCLAW_HTTP_FORMAT=generic` 时发送：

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

`OPENCLAW_HTTP_FORMAT=weixin-sendmessage` 时发送 `@tencent-weixin/openclaw-weixin` 后端 `sendmessage` 形状：

```json
{
  "msg": {
    "to_user_id": "wechat-peer-id",
    "context_token": "optional",
    "item_list": [
      { "type": 1, "text_item": { "text": "Multica 任务进度..." } }
    ]
  }
}
```

通常不建议本服务直接保存微信后端 token。更推荐把发送接口放在 OpenClaw Gateway 或同机侧车里，由它使用已登录的 OpenClaw 状态目录完成投递。
