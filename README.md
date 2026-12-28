# Nexus AI Office · 安全接入 DeepSeek

GitHub Pages 上的 Nexus 前端保持不变；DeepSeek 的调用改由 Cloudflare Worker 代为完成，API Key 只保存在 Worker Secret 中，永远不会上传到前端或 GitHub。

> 当前线上状态（2026-12-29）：前端在 GitHub Pages，Worker 已部署在 <https://nexus-api.agent-nxs.workers.dev>，`config.js` 已指向该地址；D1 的 `users`、`sessions`、`usage_daily`、`rate_limits` 表已就绪，`DB` 绑定正常；注册邀请码 Secret 已配置（由管理员另行提供，不在仓库中）。**目前唯一未配置的是 DeepSeek API Key**：没有它时注册、登录和额度面板可用，点击发送会提示“DeepSeek 服务尚未完成配置”。

## 现在点击 DeepSeek 卡片会发生什么

- **输入框里有文字**：点击底部 DeepSeek 卡片会立即把这段任务发送给 DeepSeek（附件文本也会一并附上），会清空主输入框，并在对话面板里显示用户消息、生成状态和回复。
- **输入框为空**：点击卡片只打开 DeepSeek 对话面板并聚焦输入框；你输入问题后点“发送”。如果尚未登录，会先弹出登录/注册窗口，登录成功后会继续执行刚才被暂停的发送。
- **Nexus 队长的派活**：当主输入框的内容被路由到 DeepSeek（例如“写代码”类任务）时，也是先完成登录校验，再通过同一个 Worker 调用 DeepSeek。
- 卡片上的 3D 小人仍会显示“DeepSeek 生成中”，完成后回到“待命”，日志中会记录调用与完成/失败。

没有配置 DeepSeek Key 时，注册、登录、配额和面板仍可使用，但发送消息会收到“DeepSeek 服务尚未完成配置”的提示；输入的文字会恢复在输入框中，不会丢失。

## 安全架构

```text
手机 Safari / PWA（https://31444.github.io/ai-office/）
        │  只携带用户会话令牌，不携带 DeepSeek Key
        │  POST /api/deepseek（Authorization: Bearer）
        ▼
Cloudflare Worker（nexus-api，代码在 worker/）
        ├── D1：用户、会话哈希、每日用量、登录限流
        ├── Secret：DEEPSEEK_API_KEY
        └── https://api.deepseek.com/chat/completions
```

**GitHub Pages 只能托管静态文件，不能保存 API Key。** 因此无法只靠 GitHub Pages 安全调用 DeepSeek；必须像上面这样把 Worker 部署到 Cloudflare。

已实现的安全措施包括：

- 邮箱+密码登录，PBKDF2 加盐哈希；会话令牌为随机 256 位、数据库只存 SHA-256 哈希。
- 邀请码注册（`SIGNUP_INVITE_CODE`）；未配置时关闭注册。
- 每用户每日请求数/ token 额度，D1 原子扣减；上游失败退还请求次数。
- 登录/注册按 IP 限流，后端固定系统提示词和模型白名单，限制输入/输出长度与超时。
- Worker 只向浏览器返回统一错误，不转发 DeepSeek 原始错误，不记录密钥、密码、令牌或提示词。
- 前端 CSP、所有用户可控文本做 HTML 转义、DeepSeek 回复只用 `textContent` 渲染。
- Service Worker 只缓存同源静态资源，不缓存任何 API 响应；Three.js 改为本地打包。
- 前端使用 Bearer Token 而不是跨站 Cookie，避免手机浏览器对第三方 Cookie 的限制。

完整的威胁模型、上线前清单和当前仍未实现的项（邮箱验证、密码找回、管理员后台、支付等）见 [SECURITY.md](SECURITY.md)。

## 当前部署与后续操作

Worker、D1 和注册邀请码已经完成部署，**不需要重新建库或重新部署**。剩下要做的是配置 DeepSeek Key，然后在手机上验收。

### 1. 配置 DeepSeek API Key

到 <https://platform.deepseek.com/api_keys> 创建并充值。**不要把 Key 发到聊天、前端代码或 GitHub**，只保存为 Worker Secret。二选一：

- **Cloudflare 控制台**：Workers & Pages → `nexus-api` → Settings → Variables and Secrets → Add → Secret，名称填 `DEEPSEEK_API_KEY`；
- **或命令行**（在本目录执行）：

```bash
cd worker
pnpm install
pnpm exec wrangler login
pnpm exec wrangler secret put DEEPSEEK_API_KEY
```

保存后不需要改代码或重建 D1，下一次请求会直接使用新的 Secret。没有 Key 时注册、登录、额度和页面仍然可用，接口会安全地返回“服务尚未完成配置”。

### 2. 手机端验收

1. 在 iPhone Safari 打开或刷新 <https://31444.github.io/ai-office/>；已安装 PWA 的话先关闭再打开，并刷新一次，让新版 Service Worker 更新。
2. 首次使用先注册：邮箱、至少 10 位密码、邀请码（邀请码由管理员另行提供，不在仓库里）。
3. 输入框为空时点 DeepSeek 卡片，应打开对话面板；输入框有文字时点卡片，应直接发送并在面板中显示回复。
4. 退出登录后再点 DeepSeek 卡片，应先弹出登录窗口，登录成功后继续刚才的动作。
5. 如果仍显示旧界面，可清除该站点的网站数据后重新打开，或确认 GitHub Pages 已发布最新提交。

当前 Worker 只有 `workers.dev` 地址。若手机所在网络无法访问该域名，请开启 VPN，或给 Worker 绑定一个已接入 Cloudflare 的域名（同时更新 `config.js`、`ALLOWED_ORIGINS` 和 `index.html` 的 `connect-src`）。

### 3. 以后更新 Worker

```bash
cd worker
pnpm install
pnpm exec wrangler deploy
```

`worker/wrangler.toml` 已填好真实的 D1 编号和 `DB` 绑定。`DEEPSEEK_API_KEY` 和 `SIGNUP_INVITE_CODE` 只能用 `wrangler secret put <名称>` 修改或轮换，不要写进 `wrangler.toml`，也不要提交到 Git。完整部署与维护参考见 [worker/README.md](worker/README.md)。

### 4. 以后更新前端

直接修改文件并推送到本仓库，GitHub Pages 会自动更新；不需要再手工上传。更新后若手机仍加载旧缓存，关闭并重新打开 PWA。

## 文件说明

| 路径 | 说明 |
|---|---|
| `index.html` | 单页 PWA：原有 3D 办公室、登录/注册弹窗、DeepSeek 对话面板、安全请求封装。 |
| `config.js` | 公开前端配置，已填写真实 Worker 地址；其中没有任何密钥。 |
| `sw.js` | 更新后的离线壳缓存，不缓存 API 与跨域响应。 |
| `three.min.js` | 从仓库原始 webarchive 中恢复出来的真实 Three.js r158 构建（原文件实际是 Safari 网页归档，不能作为脚本运行）；现在从本地加载，不依赖 CDN。 |
| `worker/` | Cloudflare Worker 源码、D1 迁移、Wrangler 配置、安全测试、部署文档。 |
| `SECURITY.md` | 安全模型、已知边界、上线检查清单。 |
| `README.md` | 本说明。 |

## 验证情况

- **线上 Worker**：健康检查、CORS 预检、邀请码注册、登录态查询、未配置 Key 时安全失败、登出、会话失效全部通过；临时测试账号已删除。
- **自动化测试**：`worker/test/worker.test.mjs` 共 16 项通过，覆盖密码/会话哈希、邀请码、限流、上游失败退款、密钥不泄露和配额。
- **本地真实运行时**：在 `workerd + D1` 上完成 HTTP 联调，注册、登录、CORS、DeepSeek Mock 调用、用量回写、配额拦截和登出都通过。
- **前端静态检查**：4 段内联脚本语法无误、无重复 id、无内联事件属性、CSP 存在、Three.js 本地文件可定义 `THREE`（r158）。
- **线上手机端浏览器验收**：用 Chrome 移动端视口（390×844、触摸模拟）对 GitHub Pages 实测通过：卡片与 Three.js 正常加载、Service Worker `ai-office-v7` 生效、空输入点卡片打开面板并聚焦、有文字点卡片触发登录、邀请码注册成功、注册后的 DeepSeek 请求到达 Worker 并收到未配置 Key 的 503 提示、输入恢复、退出登录撤销会话并清除本地令牌；临时测试账号已删除。
- **尚未完成**：`DEEPSEEK_API_KEY` 尚未配置，真实 DeepSeek 回复还无法产生；iPhone 实机 Safari/PWA 还需你验收。移动端视口自动化测试不能完全替代实机测试。

## 已知限制

- 仅支持 DeepSeek 两个模型 `deepseek-flash`（默认，关闭思考）和 `deepseek-v4-pro`；修改模型/思考开关在 Worker 的 `wrangler.toml` 中完成并重新部署。
- 额度按 UTC 日期重置；需求若按北京时间零点重置，需要调整 Worker 中的日期计算。
- 没有邮箱验证、密码找回、管理员后台、支付或用户级额度管理；当前是邀请制最小可用版本，公开面向客户前建议先按 [SECURITY.md](SECURITY.md) 的清单补齐。
- 对话不在服务端持久化；刷新页面或退出登录会清空面板里的会话。DeepSeek 的回复按普通文本显示，不执行 Markdown/HTML。
- Kimi、豆包、WorkBuddy 以及 Nexus 派给它们的任务仍是原来的演示逻辑，只有 DeepSeek 使用真实 API。
- Worker 目前只有 `workers.dev` 地址，没有自定义域名；个别网络可能无法直连，届时需要 VPN 或自定义域名。
