# Nexus API Worker（Cloudflare Workers + D1）

手机上的 Nexus 前端是静态 PWA；它不保存 DeepSeek API Key。这个 Worker 是唯一持有 Key 的地方：

```
手机浏览器 / GitHub Pages 前端
        │ HTTPS + Authorization: Bearer <登录令牌>
        ▼
Cloudflare Worker (nexus-api)
        ├── D1：用户、会话、每日额度、登录限流
        ├── Worker Secret：DEEPSEEK_API_KEY
        └── https://api.deepseek.com/chat/completions
```

当前仓库中**没有任何真实 DeepSeek Key**。没有配置 `DEEPSEEK_API_KEY` 时，注册、登录和额度功能可以工作，但 DeepSeek 调用会安全地返回“DeepSeek 服务尚未完成配置”。

> 当前项目状态（2026-12-29）：Worker `nexus-api` 已部署在 <https://nexus-api.agent-nxs.workers.dev>；D1 数据库 `ai-office-db` 已创建，绑定名 `DB`，四张业务表已存在；`SIGNUP_INVITE_CODE` Secret 已配置；`DEEPSEEK_API_KEY` 尚未配置。**不要为当前项目重复执行 `wrangler d1 create`。**

## 前置条件

- Cloudflare 账号。
- Node.js 22.19 或更新版本（当前 Wrangler 4 的要求）。
- `pnpm`（也可以用 npm，但命令中的 `pnpm exec` 要换成 `npx`）。
- 申请 DeepSeek 官方 API Key：<https://platform.deepseek.com/api_keys>。

> PBKDF2 密码哈希需要一定 CPU。若 Cloudflare Workers 免费套餐出现 CPU 时间限制，生产环境建议启用 Workers Paid；不要为了省 CPU 把 `PBKDF2_ITERATIONS` 降得很低。当前代码默认 100,000 次。

## 当前部署的更新步骤

### 1. 安装依赖并确认登录

在本目录执行：

```bash
cd worker
pnpm install
pnpm exec wrangler login
```

已有 Cloudflare 登录时可跳过 `login`。`pnpm install` 按 `pnpm-lock.yaml` 安装锁定版本的 Wrangler，`node_modules` 不会提交到 Git。

### 2. 配置或轮换 Secret

```bash
pnpm exec wrangler secret put DEEPSEEK_API_KEY
pnpm exec wrangler secret put SIGNUP_INVITE_CODE
```

- `DEEPSEEK_API_KEY`：**目前唯一还缺的配置**。到 <https://platform.deepseek.com/api_keys> 创建并充值后设置。只在这里输入，不要写入 `wrangler.toml`、前端、Git 或聊天记录。
- `SIGNUP_INVITE_CODE`：注册邀请码，**当前已配置**，无需重复设置；只有知道邀请码的人才能创建账号，邀请码由管理员另行保存，不在仓库中。要更换时再次执行该命令；不配置它时 Worker 会关闭注册。

Secret 保存后不需要重新部署，也不需要修改代码或 D1。

### 3. 部署代码更新

```bash
pnpm exec wrangler deploy
```

`wrangler.toml` 已经填好真实的 D1 编号、`DB` 绑定和 `ALLOWED_ORIGINS`。终端会显示 Worker 地址 <https://nexus-api.agent-nxs.workers.dev>。不要为了修复数据库问题再次建库或改绑定名。

### 4. 验证

```bash
curl https://nexus-api.agent-nxs.workers.dev/api/health
```

应返回 `{"ok":true,"service":"nexus-api"}`。然后按项目根目录 [README.md](../README.md) 的“手机端验收”步骤测试注册、登录和 DeepSeek 卡片。没有配置 `DEEPSEEK_API_KEY` 时，DeepSeek 调用会返回统一的 `server_not_configured` 提示，属于预期行为。

### 5. 前端地址

项目根目录 `config.js` 已填：

```js
window.NEXUS_CONFIG = Object.freeze({
  apiBase: "https://nexus-api.agent-nxs.workers.dev",
  requestTimeoutMs: 75000
});
```

`index.html` 的 CSP 已允许 `https://*.workers.dev`。如果以后改用自定义 Worker 域名，需要同时更新 `config.js`、本文的验证地址，以及 `index.html` 的 `connect-src` CSP，并把实际前端 Origin 写入 `ALLOWED_ORIGINS`。

## 从零搭建新环境（可选）

只有要另建一个环境时才需要以下步骤。当前项目已经部署，跳过此节。

1. 创建 D1：

   ```bash
   pnpm exec wrangler d1 create ai-office-db
   ```

   把输出的 `database_id` 写入 `wrangler.toml`，并确认 `binding = "DB"`、`database_name = "ai-office-db"`。

2. 确认前端来源：

   ```toml
   ALLOWED_ORIGINS = "https://31444.github.io"
   ```

   `https://31444.github.io/ai-office/` 的浏览器 Origin 是 `https://31444.github.io`（不带路径和末尾 `/`）。多个来源用逗号分隔，不要使用 `*`。

3. 执行数据库迁移：

   ```bash
   pnpm exec wrangler d1 migrations apply ai-office-db --remote
   ```

4. 写入 Secret 并部署：

   ```bash
   pnpm exec wrangler secret put SIGNUP_INVITE_CODE
   pnpm exec wrangler secret put DEEPSEEK_API_KEY
   pnpm exec wrangler deploy
   ```

## 当前模型与额度

`wrangler.toml` 的默认值：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `DEEPSEEK_MODEL` | `deepseek-flash` | 官方当前模型名；另一个可选值为 `deepseek-v4-pro`。 |
| `DEEPSEEK_THINKING` | `disabled` | 默认关闭思考以降低延迟和成本；设为 `enabled` 可开启。 |
| `DEEPSEEK_MAX_TOKENS` | `1024` | 单次回答最大输出 tokens。 |
| `DAILY_REQUEST_LIMIT` | `30` | 每用户每天最大请求次数（UTC 零点重置）。 |
| `DAILY_TOKEN_LIMIT` | `120000` | 每用户每天最大 token 总量（含输入、输出和思考 tokens）。 |
| `DEEPSEEK_TIMEOUT_MS` | `60000` | 上游超时时间。 |
| `PBKDF2_ITERATIONS` | `100000` | 密码哈希迭代次数，可用 Secret 或变量覆盖。 |

修改 `[vars]` 后重新 `pnpm exec wrangler deploy` 即可。API Key 与 DeepSeek 余额属于你的 Cloudflare/DeepSeek 账户；Worker 不会把 Key 写入 D1，也不会记录提示词原文。

官方文档：<https://api-docs.deepseek.com/>、<https://api-docs.deepseek.com/api/create-chat-completion/>。

## 本地开发

仅在本地测试时：

```bash
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars，填入测试用邀请码；DeepSeek Key 可先留空
pnpm exec wrangler d1 migrations apply ai-office-db --local
pnpm dev
```

把项目根目录 `config.js` 的 `apiBase` 临时改成空字符串，再用静态服务器在 `http://127.0.0.1:8788` 提供前端；`index.html` 在 localhost 下会自动把 API 地址指向 `http://127.0.0.1:8787`。测试完成后把 `apiBase` 恢复为线上地址。

`.dev.vars` 已被 `.gitignore` 忽略，**不要上传到 GitHub**。

自动测试：

```bash
pnpm test
```

测试使用 Node 内置 SQLite 模拟 D1、使用 Mock DeepSeek 上游，不消耗真实额度。测试覆盖：邀请码注册、密码哈希、会话哈希、登录限流、CORS、消息校验、服务端 Key 与系统提示词、失败退款、每日请求配额、登出，以及报错不泄露密钥。

## 接口

| 方法 | 路径 | 鉴权 | 用途 |
|---|---|---|---|
| `GET` | `/api/health` | 否 | 健康检查。 |
| `POST` | `/api/auth/register` | 邀请码 | 创建账号并返回会话令牌。 |
| `POST` | `/api/auth/login` | 否 | 登录并返回会话令牌。 |
| `POST` | `/api/auth/logout` | 可选 | 撤销当前会话。 |
| `GET` | `/api/auth/me` | 是 | 当前用户与今日额度。 |
| `POST` | `/api/deepseek` | 是 | 代理 DeepSeek Chat Completions。 |

请求成功响应示例（`/api/deepseek`）：

```json
{
  "reply": "回答正文",
  "model": "deepseek-flash",
  "finishReason": "stop",
  "truncated": false,
  "usage": { "promptTokens": 12, "completionTokens": 8, "totalTokens": 20 },
  "quota": { "requests": 1, "requestLimit": 30, "totalTokens": 20, "tokenLimit": 120000 }
}
```

错误均为 `{"error":{"code":"...","message":"..."}}`；上游错误经过统一映射，不向浏览器透传 DeepSeek 原始错误、密钥或账户信息。

## 上线前必读

- **不要把 `.dev.vars`、真实 API Key 或真实邀请码提交到 GitHub。** `.dev.vars.example` 只有占位符。
- 不要将 `DEEPSEEK_API_KEY` 改成 `wrangler.toml` 里的 `[vars]`；请始终使用 Secret。
- `SIGNUP_INVITE_CODE` 是共享的注册口令：只发给可信用户；发现泄露后立刻轮换。当前版本没有邮箱验证、密码找回和管理员后台，面向公开客户大规模售卖前请先补齐这些，详见项目根目录 [SECURITY.md](../SECURITY.md)。
- 如果需要在 Cloudflare 控制台查看日志，Worker 只记录上游状态和用户 UUID，不记录 API Key、密码、会话令牌或用户提示词。
- 当前 Worker 只有 `workers.dev` 地址；若用户网络无法直连，需要 VPN 或为 Worker 绑定自定义域名。
