# 安全设计与上线边界

## 已经落实的控制

1. **API Key 只在服务端**
   - DeepSeek Key 只从 Cloudflare Worker Secret 读取（`env.DEEPSEEK_API_KEY`）。
   - 前端代码、`config.js`、Git、localStorage 和 D1 中都不会出现 DeepSeek Key。
   - Worker 不向浏览器转发上游原始错误；测试中有断言检查响应不包含 Key。

2. **账号与会话**
   - 注册必须提供 `SIGNUP_INVITE_CODE`；未配置该 Secret 时注册完全关闭。
   - 密码按用户随机 16 字节 salt 做 PBKDF2-HMAC-SHA-256（默认 100,000 次），只保存哈希。
   - 会话令牌为 256 位随机值；数据库只保存其 SHA-256 哈希，并设置有效期（默认 30 天）。
   - 登录对不存在的邮箱也执行一次 PBKDF2，避免明显的时间侧信道。
   - 登录和注册失败使用统一文案，减少账号枚举信息。

3. **DeepSeek 调用防护**
   - 每次调用必须携带有效会话令牌。
   - 只允许 `deepseek-flash` / `deepseek-v4-pro` 两个模型；模型和系统提示词由服务端决定，客户端不能覆盖 system 消息。
   - 请求体最大 64 KiB；最多 20 条消息、单条约 8000 字符、总计约 24000 字符。
   - 每用户每日请求数和 token 预算由 D1 原子计数；上游失败会退还请求次数。
   - 单次输出限制（默认 1024 tokens）、上游调用超时（默认 60 秒）。
   - 上游 401/402/429/5xx 映射为统一中文错误，不泄露内部细节。
   - 上游请求传入不含个人信息的 `user_id`（随机 UUID），不使用用户邮箱。

4. **浏览器侧**
   - `index.html` 使用 CSP 限制脚本、样式、图片和连接目标；Three.js 改为本地文件，不再从 unpkg CDN 加载。
   - 所有会进入 `innerHTML` 的用户可控文本（任务、日志、附件名、昵称、邮箱）都经过 `escapeHtml`；DeepSeek 回复仅通过 `textContent` 插入。
   - Service Worker 只缓存同源静态资源，不缓存任何 `/api/` 或跨域 Worker 响应。
   - API 使用 `Authorization: Bearer`，不依赖第三方 Cookie，因此对手机 Safari 的第三方 Cookie 限制更稳。
   - CORS 只允许 `ALLOWED_ORIGINS` 中的精确 Origin；登录/注册接口不提供通配跨域。

5. **体积与供应链**
   - 前端依赖已本地打包；Worker 的运行依赖由 Cloudflare 提供，仓库只提交 `package.json`、lockfile 和源码，不提交 `node_modules`。
   - 源码中的测试 Key 和邀请码都只是明显无效的测试字符串。

## 还没做的、公开商用前要补齐

- **邮箱验证、密码找回、强制退出、修改密码**：当前没有邮件发送服务，仅邀请码注册；需要接入邮件服务并增加相应流程。
- **管理员后台/用户删除/封禁/额度调整**：当前额度通过 Worker 环境变量全局设置；没有用户级后台。
- **支付与账务**：当前没有订阅、订单、退款或用户级余额；只按用户每日请求/token 配额限制成本。
- **CAPTCHA / 人机验证**：注册靠邀请码、登录按 IP 限流；公开注册前建议加 Cloudflare Turnstile 或类似能力。
- **更强会话存储**：会话令牌目前存在前端 localStorage。为了兼容 GitHub Pages 与 workers.dev 的跨源登录，没有使用 HttpOnly Cookie。若以后把前端也托管到 Worker/自定义域名，建议改为同源 HttpOnly + Secure + SameSite Cookie，进一步降低 XSS 窃取会话的风险。
- **严格 CSP**：单文件 PWA 仍使用内联脚本，所以 CSP 含 `'unsafe-inline'`。若重构为外链脚本，可移除 `'unsafe-inline'`。不要在未来随意拼接 HTML 到页面。
- **数据合规**：用户提示词会发往 DeepSeek API，适用 DeepSeek 的条款与数据政策；当前服务端不保存对话原文。上线前应准备隐私政策、用户协议、数据删除机制，并按目标市场评估备案/合规要求。
- **分布式滥用防护**：每用户配额和登录限流已落 D1；面向大规模攻击可再加 Cloudflare WAF/Rate Limiting、Turnstile 和多区域监控。
- **Cloudflare 套餐**：PBKDF2 会消耗 Worker CPU，若 Free 套餐触发 CPU 限制，应升级 Workers Paid；不要把迭代次数降到不安全的水平。

## 上线检查清单（截至 2026-12-29）

- [x] `worker/wrangler.toml` 已填真实 D1 `database_id`（`ai-office-db`），`ALLOWED_ORIGINS` 是实际前端 Origin `https://31444.github.io`。
- [x] 线上 Worker 的 D1 绑定名为 `DB`，四张业务表已存在；已用生产接口验证注册、登录态和登出。
- [x] `SIGNUP_INVITE_CODE` 已用 `wrangler secret put` 配置，未写入任何提交文件；邀请码由管理员另行保存。
- [x] `config.js` 的 `apiBase` 已填实际 Workers 地址 `https://nexus-api.agent-nxs.workers.dev`。
- [x] 已用 Chrome 移动端视口对线上 GitHub Pages 实测卡片加载、注册、DeepSeek 无 Key 提示、输入恢复和登出；临时账号已删除。
- [ ] `DEEPSEEK_API_KEY` 尚未配置；这是目前唯一的上线阻塞。配置后真实 DeepSeek 调用才会启用。
- [ ] 配置 Key 后，用普通用户账号验证“点击 DeepSeek 卡片 → 收到真实回复”。
- [ ] 配置 Key 后，验证额度耗尽后的提示与输入恢复。
- [ ] 手机 Safari/PWA 首次打开后刷新一次，确认 Service Worker 缓存已更新到新版本。
- [x] 已核对 GitHub 远端只有预期源码与文档，没有 `.dev.vars`、真实 Key、真实邀请码、`.wrangler` 或 `node_modules`；发布包扫描也未包含邀请码。
