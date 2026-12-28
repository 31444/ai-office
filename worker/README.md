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

## 前置条件

- Cloudflare 账号。
- Node.js 22.19 或更新版本（当前 Wrangler 4 的要求）。
- `pnpm`（也可以用 npm，但命令中的 `pnpm exec` 要换成 `npx`）。
- 申请 DeepSeek 官方 API Key：<https://platform.deepseek.com/api_keys>。

> PBKDF2 密码哈希需要一定 CPU。若 Cloudflare Workers 免费套餐出现 CPU 时间限制，生产环境建议启用 Workers Paid；不要为了省 CPU 把 `PBKDF2_ITERATIONS` 降得很低。

## 首次部署（约 5 分钟）

在本目录执行：

```bash
cd worker
pnpm install
pnpm exec wrangler login
```

### 1. 创建 D1 数据库

```bash
pnpm exec wrangler d1 create nexus-office
```

把输出的 `database_id` 填到本目录 `wrangler.toml` 的 `REPLACE_WITH_YOUR_D1_DATABASE_ID` 位置。

### 2. 确认前端来源

`wrangler.toml` 中默认：

```toml
ALLOWED_ORIGINS = "https://31444.github.io"
```

你的 GitHub Pages 地址是 `https://31444.github.io/ai-office/`，浏览器 Origin 就是 `https://31444.github.io`，所以可以保持默认。以后换成自定义域名时，要改成实际 Origin（不带末尾 `/`，不要用 `*`）。

### 3. 执行数据库迁移

```bash
pnpm exec wrangler d1 migrations apply nexus-office --remote
```

### 4. 写入两个 Secret

```bash
pnpm exec wrangler secret put DEEPSEEK_API_KEY
pnpm exec wrangler secret put SIGNUP_INVITE_CODE
```

- `DEEPSEEK_API_KEY`：你的 DeepSeek 官方 Key。**只在这里输入，不要写入 `wrangler.toml`、前端、Git 或聊天记录。**
- `SIGNUP_INVITE_CODE`：注册邀请码，建议用密码管理器生成至少 24 位随机字符串。只有知道邀请码的人才能创建账号；不设置它时，Worker 会直接关闭注册。
- 修改邀请码只需要再次运行 `wrangler secret put SIGNUP_INVITE_CODE`。

### 5. 部署

```bash
pnpm exec wrangler deploy
```

终端会输出类似 `https://nexus-api.<你的子域>.workers.dev` 的地址。打开 `https://<该地址>/api/health`，看到 `{"ok":true,...}` 即表示 Worker 正常运行。

### 6. 把 Worker 地址填到前端

打开项目根目录的 `config.js`：

```js
window.NEXUS_CONFIG = Object.freeze({
  apiBase: "https://nexus-api.<你的子域>.workers.dev",
  requestTimeoutMs: 75000
});
```

然后把 `config.js` 一并上传到 GitHub Pages 仓库。`index.html` 的 CSP 已允许 `https://*.workers.dev`；如果以后给 Worker 配置自定义域名，需要把该域名也加到 `index.html` 的 `connect-src`。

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
| `PBKDF2_ITERATIONS` | `100000` | 密码哈希迭代次数，可用 secret/变量覆盖。 |

修改 `[vars]` 后重新 `pnpm exec wrangler deploy` 即可。API Key 与 DeepSeek 密码/余额属于你的 Cloudflare/DeepSeek 账户；Worker 不会把 Key 写入 D1，也不会记录提示词原文。

官方文档：<https://api-docs.deepseek.com/>、<https://api-docs.deepseek.com/api/create-chat-completion/>。

## 本地开发

仅在本地测试时：

```bash
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars，填入测试用邀请码；DeepSeek Key 可先留空
pnpm exec wrangler d1 migrations apply nexus-office --local
pnpm dev
```

`.dev.vars` 已被 `.gitignore` 忽略，**不要上传到 GitHub**。本地前端可在项目根目录用静态服务器运行，然后访问 `http://127.0.0.1:8788`；`config.js` 在 localhost 下会自动指向 `http://127.0.0.1:8787`。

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
