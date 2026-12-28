# Nexus AI Office · 安全接入 DeepSeek

GitHub Pages 上的 Nexus 前端保持不变；DeepSeek 的调用改由 Cloudflare Worker 代为完成，API Key 只保存在 Worker Secret 中，永远不会上传到前端或 GitHub。

> 当前交付的是**已改好但尚未由你上传/部署的源码包**。项目里不包含任何真实 DeepSeek Key、Cloudflare 凭据或真实注册邀请码。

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

## 你需要完成的部署步骤

### 第一步：部署 Cloudflare Worker（必须先做）

详细命令见 [worker/README.md](worker/README.md)，核心步骤：

```bash
cd worker
pnpm install
pnpm exec wrangler login
pnpm exec wrangler d1 create nexus-office
# 把输出的 database_id 填进 worker/wrangler.toml
pnpm exec wrangler d1 migrations apply nexus-office --remote
pnpm exec wrangler secret put SIGNUP_INVITE_CODE
pnpm exec wrangler secret put DEEPSEEK_API_KEY
pnpm exec wrangler deploy
```

最后两步中，邀请码可以先用密码管理器生成一个随机字符串；DeepSeek Key 现在没有也可以先跳过，Worker 仍可部署，注册/登录/额度可用；申请到 Key 后再执行 `pnpm exec wrangler secret put DEEPSEEK_API_KEY` 即可，不需要改代码。

部署成功后会得到 `https://nexus-api.<你的子域>.workers.dev`。

### 第二步：把 Worker 地址写进前端配置

编辑本包的 `config.js`：

```js
window.NEXUS_CONFIG = Object.freeze({
  apiBase: "https://nexus-api.<你的子域>.workers.dev",
  requestTimeoutMs: 75000
});
```

这里只能放公开的 Worker 地址，**千万不要放 DeepSeek Key**。

### 第三步：用 GitHub 网页上传

在 `31444/ai-office` 仓库中，用 **Add file → Upload files**（或把文件拖入上传区）上传本包里的以下内容，保持目录层级：

```
index.html
config.js
sw.js
three.min.js
.gitignore
README.md
SECURITY.md
worker/          （整个 worker 文件夹）
```

提交后等待 GitHub Pages 自动构建（通常 1–2 分钟）。然后手机上访问 <https://31444.github.io/ai-office/>，建议把已安装的 PWA 关闭再重新打开一次，让新版 Service Worker 生效。

**注意：**

- 不要把 `worker/.dev.vars`、`worker/.wrangler/`、`node_modules/` 上传到 GitHub；本包已经排除了它们。
- 先部署 Worker 并填好 `config.js` 再上传前端，否则线上页面会显示“服务端地址未配置或返回异常”。
- GitHub 上传界面可能会隐藏以 `.` 开头的文件；`.gitignore` 只是防止误提交的辅助项，不传也不影响运行，但不要上传任何密钥文件。
- 如果以后使用自定义 Worker 域名，还需要把该域名加入 `index.html` 的 `connect-src` CSP；使用 `workers.dev` 时已由 `https://*.workers.dev` 覆盖。

## 文件说明

| 路径 | 说明 |
|---|---|
| `index.html` | 单页 PWA：原有 3D 办公室、登录/注册弹窗、DeepSeek 对话面板、安全请求封装。 |
| `config.js` | 公开前端配置，只填写 Worker 地址；先在本地留空，部署后填。 |
| `sw.js` | 更新后的离线壳缓存，不缓存 API 与跨域响应。 |
| `three.min.js` | 从仓库原始 webarchive 中恢复出来的真实 Three.js r158 构建（原文件实际是 Safari 网页归档，不能作为脚本运行）；现在从本地加载，不依赖 CDN。 |
| `worker/` | Cloudflare Worker 源码、D1 迁移、Wrangler 配置、安全测试、部署文档。 |
| `SECURITY.md` | 安全模型、已知边界、上线检查清单。 |
| `README.md` | 本说明。 |

## 验证情况

- **Cloudflare Worker 真实运行时**：在本地 `workerd + D1` 上完成 HTTP 联调，注册、登录、CORS、DeepSeek Mock 调用、用量回写、第 4 次请求触发配额、登出都通过。
- **自动化测试**：`worker/test/worker.test.mjs` 共 16 项通过，覆盖密码/会话哈希、邀请码、限流、上游失败退款、密钥不泄露和配额。
- **前端静态检查**：4 段内联脚本语法无误、无重复 id、无内联事件属性、CSP 存在、Three.js 本地文件可定义 `THREE`（r158）。
- **尚未完成**：本地无头浏览器端到端自动化在修复 Three.js 前被环境权限拒绝，尚未重新执行；真实 DeepSeek API 也尚未用真实 Key 调用（目前没有 Key）。因此上线前请在手机上实际走一遍“注册 → 登录 → 点 DeepSeek 卡片 → 看到回复 → 用完额度/失败提示”的流程。

## 已知限制

- 仅支持 DeepSeek 两个模型 `deepseek-flash`（默认，关闭思考）和 `deepseek-v4-pro`；修改模型/思考开关在 Worker 的 `wrangler.toml` 中完成并重新部署。
- 额度按 UTC 日期重置；需求若按北京时间零点重置，需要调整 Worker 中的日期计算。
- 没有邮箱验证、密码找回、管理员后台、支付或用户级额度管理；当前是邀请制最小可用版本，公开面向客户前建议先按 [SECURITY.md](SECURITY.md) 的清单补齐。
- 对话不在服务端持久化；刷新页面或退出登录会清空面板里的会话。DeepSeek 的回复按普通文本显示，不执行 Markdown/HTML。
- Kimi、豆包、WorkBuddy 以及 Nexus 派给它们的任务仍是原来的演示逻辑，只有 DeepSeek 使用真实 API。
