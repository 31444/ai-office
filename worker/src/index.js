/**
 * Nexus API Worker
 *
 * Security model:
 * - The DeepSeek API key lives only in Cloudflare Worker secrets.
 * - The public frontend authenticates with a random bearer session token.
 * - Passwords are salted + PBKDF2-HMAC-SHA-256 hashed before storage.
 * - Sessions are stored as SHA-256 hashes, never as raw tokens.
 * - Every DeepSeek call is authenticated, input-limited, time-limited,
 *   and accounted against a per-user daily request/token quota.
 */

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const MAX_BODY_BYTES = 64 * 1024;
const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 8000;
const MAX_TOTAL_CHARS = 24000;
const MIN_PASSWORD_CHARS = 10;
const MAX_PASSWORD_CHARS = 128;
const DEFAULT_MODEL = "deepseek-flash";
const ALLOWED_MODELS = new Set(["deepseek-flash", "deepseek-v4-pro"]);
const DUMMY_SALT = "00000000000000000000000000000000";
const DEFAULT_SYSTEM_PROMPT =
  "你是 Nexus AI Office 中的 DeepSeek 专家，擅长逻辑推理、编程和问题分析。" +
  "请直接、准确地解决用户的问题。代码请使用 Markdown 代码块。" +
  "默认使用中文回答；如果用户使用其他语言，则跟随用户使用的语言。";

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

function jsonResponse(payload, status = 200, corsHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...JSON_HEADERS, ...corsHeaders },
  });
}

function errorResponse(err, corsHeaders = {}) {
  return jsonResponse({ error: { code: err.code, message: err.message } }, err.status, corsHeaders);
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function intEnv(env, name, fallback, min, max) {
  const raw = env[name];
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function parseAllowedOrigins(env, requestUrl) {
  const raw = String(env.ALLOWED_ORIGINS || "");
  const allowed = new Set(
    raw
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
  // Same-origin deployments need no explicit CORS entry.
  allowed.add(requestUrl.origin);
  return allowed;
}

function corsHeadersFor(request, allowedOrigins) {
  const origin = request.headers.get("Origin");
  if (!origin) return { headers: {}, allowed: true };
  if (!allowedOrigins.has(origin)) return { headers: {}, allowed: false };
  return {
    headers: {
      "access-control-allow-origin": origin,
      vary: "Origin",
    },
    allowed: true,
  };
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "127.0.0.1";
}

async function readJson(request) {
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new HttpError(415, "unsupported_media_type", "请求格式无效");
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
    throw new HttpError(413, "payload_too_large", "请求内容过长");
  }
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not object");
    return value;
  } catch {
    throw new HttpError(400, "invalid_json", "请求格式无效");
  }
}

function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new Error("invalid hex");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return bytesToHex(new Uint8Array(digest));
}

async function hashPassword(password, saltHex, iterations) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: hexToBytes(saltHex), iterations, hash: "SHA-256" },
    key,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function validEmail(email) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function cleanDisplayName(value, email) {
  const cleaned = String(value || "")
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32);
  return cleaned || email.split("@")[0].slice(0, 32) || "Nexus 用户";
}

function validatePassword(password) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_CHARS) {
    throw new HttpError(400, "weak_password", `密码至少需要 ${MIN_PASSWORD_CHARS} 位`);
  }
  if (password.length > MAX_PASSWORD_CHARS) {
    throw new HttpError(400, "invalid_password", "密码过长");
  }
}

async function rateLimited(env, bucket, key, windowSeconds, limit) {
  if (limit <= 0) return false;
  const windowStart = Math.floor(nowSeconds() / windowSeconds) * windowSeconds;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, key, window_start, hits)
     VALUES (?, ?, ?, 1)
     ON CONFLICT(bucket, key, window_start) DO UPDATE SET hits = rate_limits.hits + 1
     RETURNING hits`,
  )
    .bind(bucket, key, windowStart)
    .first();
  if (Math.random() < 0.02) {
    try {
      await env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?")
        .bind(nowSeconds() - 86400)
        .run();
    } catch {
      // cleanup is best-effort
    }
  }
  return !row || Number(row.hits) > limit;
}

async function createSession(env, userId) {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(token);
  const now = nowSeconds();
  const ttl = intEnv(env, "SESSION_TTL_DAYS", 30, 1, 90) * 86400;
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
  )
    .bind(tokenHash, userId, now, now + ttl)
    .run();
  // Keep only the most recent 10 sessions for one account.
  try {
    await env.DB.prepare(
      `DELETE FROM sessions
       WHERE user_id = ?
         AND token_hash NOT IN (
           SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 10
         )`,
    )
      .bind(userId, userId)
      .run();
  } catch {
    // Session pruning must never block login.
  }
  return token;
}

function publicUser(user) {
  return { id: user.id, email: user.email, displayName: user.display_name || user.displayName || "Nexus 用户" };
}

async function authenticatedUser(request, env) {
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(header);
  if (!match) return null;
  const tokenHash = await sha256Hex(match[1]);
  const row = await env.DB.prepare(
    `SELECT s.expires_at, u.id, u.email, u.display_name
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
  )
    .bind(tokenHash)
    .first();
  if (!row) return null;
  if (Number(row.expires_at) <= nowSeconds()) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
    return null;
  }
  return { id: row.id, email: row.email, display_name: row.display_name, tokenHash };
}

async function requireUser(request, env) {
  const user = await authenticatedUser(request, env);
  if (!user) throw new HttpError(401, "unauthorized", "请先登录");
  return user;
}

function limitsFor(env) {
  return {
    requests: intEnv(env, "DAILY_REQUEST_LIMIT", 30, 1, 10000),
    tokens: intEnv(env, "DAILY_TOKEN_LIMIT", 120000, 1000, 100000000),
    maxOutputTokens: intEnv(env, "DEEPSEEK_MAX_TOKENS", 1024, 32, 8192),
    timeoutMs: intEnv(env, "DEEPSEEK_TIMEOUT_MS", 60000, 5000, 120000),
    pbkdf2Iterations: intEnv(env, "PBKDF2_ITERATIONS", 100000, 10000, 1000000),
  };
}

async function usageFor(env, userId) {
  const row = await env.DB.prepare(
    `SELECT requests, prompt_tokens, completion_tokens, total_tokens
     FROM usage_daily WHERE user_id = ? AND day = ?`,
  )
    .bind(userId, todayUtc())
    .first();
  return {
    day: todayUtc(),
    requests: Number(row?.requests || 0),
    promptTokens: Number(row?.prompt_tokens || 0),
    completionTokens: Number(row?.completion_tokens || 0),
    totalTokens: Number(row?.total_tokens || 0),
  };
}

function quotaFor(env, usage) {
  const limits = limitsFor(env);
  return { ...usage, requestLimit: limits.requests, tokenLimit: limits.tokens };
}

async function issueUserPayload(env, user, token) {
  const usage = await usageFor(env, user.id);
  return {
    token,
    user: publicUser(user),
    usage: quotaFor(env, usage),
  };
}

async function register(request, env) {
  if (!env.SIGNUP_INVITE_CODE) {
    throw new HttpError(403, "signup_disabled", "当前暂未开放注册，请联系管理员");
  }
  const ip = clientIp(request);
  const limits = limitsFor(env);
  if (await rateLimited(env, "register_ip", ip, 3600, 5)) {
    throw new HttpError(429, "rate_limited", "注册请求过于频繁，请稍后再试");
  }
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const password = body.password;
  if (!validEmail(email)) throw new HttpError(400, "invalid_email", "请输入有效邮箱");
  validatePassword(password);
  if (body.inviteCode === undefined || !safeEqual(String(body.inviteCode || ""), env.SIGNUP_INVITE_CODE)) {
    throw new HttpError(403, "invalid_invite", "邀请码无效");
  }
  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) throw new HttpError(409, "email_exists", "该邮箱已注册");
  const salt = randomHex(16);
  const iterations = limits.pbkdf2Iterations;
  const passwordHash = await hashPassword(password, salt, iterations);
  const id = crypto.randomUUID();
  const displayName = cleanDisplayName(body.displayName, email);
  try {
    await env.DB.prepare(
      `INSERT INTO users (id, email, display_name, password_hash, password_salt, password_iterations, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, email, displayName, passwordHash, salt, iterations, nowSeconds())
      .run();
  } catch {
    throw new HttpError(409, "email_exists", "该邮箱已注册");
  }
  const token = await createSession(env, id);
  return jsonResponse(
    await issueUserPayload(env, { id, email, display_name: displayName }, token),
    201,
  );
}

async function login(request, env) {
  const ip = clientIp(request);
  if (await rateLimited(env, "login_ip", ip, 900, 20)) {
    throw new HttpError(429, "rate_limited", "登录尝试过于频繁，请稍后再试");
  }
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";
  if (!validEmail(email) || !password || password.length > MAX_PASSWORD_CHARS) {
    throw new HttpError(400, "invalid_credentials_shape", "请输入邮箱和密码");
  }
  if (await rateLimited(env, "login_pair", `${ip}|${await sha256Hex(email)}`, 900, 8)) {
    throw new HttpError(429, "rate_limited", "登录尝试过于频繁，请稍后再试");
  }
  const user = await env.DB.prepare(
    "SELECT id, email, display_name, password_hash, password_salt, password_iterations FROM users WHERE email = ?",
  )
    .bind(email)
    .first();
  const iterations = Number(user?.password_iterations || limitsFor(env).pbkdf2Iterations);
  // Always perform PBKDF2, even when the email does not exist, to reduce timing leaks.
  const candidate = await hashPassword(password, user?.password_salt || DUMMY_SALT, iterations);
  if (!user || !safeEqual(candidate, user.password_hash)) {
    throw new HttpError(401, "invalid_credentials", "邮箱或密码错误");
  }
  const token = await createSession(env, user.id);
  return jsonResponse(await issueUserPayload(env, user, token));
}

async function logout(request, env) {
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(header);
  if (match) {
    const tokenHash = await sha256Hex(match[1]);
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
  }
  return jsonResponse({ ok: true });
}

async function me(request, env) {
  const user = await requireUser(request, env);
  const usage = await usageFor(env, user.id);
  return jsonResponse({ user: publicUser(user), usage: quotaFor(env, usage) });
}

function validateMessages(input) {
  if (!Array.isArray(input) || input.length < 1) {
    throw new HttpError(400, "invalid_messages", "消息格式无效");
  }
  if (input.length > MAX_MESSAGES) {
    throw new HttpError(413, "conversation_too_long", "对话过长，请开始新对话");
  }
  const messages = [];
  let total = 0;
  for (const item of input) {
    if (!item || typeof item !== "object") throw new HttpError(400, "invalid_messages", "消息格式无效");
    if (item.role !== "user" && item.role !== "assistant") {
      throw new HttpError(400, "invalid_messages", "消息角色无效");
    }
    if (typeof item.content !== "string") throw new HttpError(400, "invalid_messages", "消息格式无效");
    const content = item.content.replace(/\u0000/g, "").trim();
    if (!content || content.length > MAX_MESSAGE_CHARS) {
      throw new HttpError(400, "invalid_messages", "单条消息为空或过长");
    }
    total += content.length;
    if (total > MAX_TOTAL_CHARS) throw new HttpError(413, "conversation_too_long", "对话过长，请开始新对话");
    messages.push({ role: item.role, content });
  }
  if (messages[messages.length - 1].role !== "user") {
    throw new HttpError(400, "invalid_messages", "最后一条消息必须来自用户");
  }
  return messages;
}

async function refundRequest(env, userId, day) {
  try {
    await env.DB.prepare(
      `UPDATE usage_daily SET requests = CASE WHEN requests > 0 THEN requests - 1 ELSE 0 END
       WHERE user_id = ? AND day = ?`,
    )
      .bind(userId, day)
      .run();
  } catch {
    // A failed refund must not hide the original upstream error.
  }
}

async function deepseek(request, env) {
  const user = await requireUser(request, env);
  if (!env.DEEPSEEK_API_KEY || !env.DB) {
    throw new HttpError(503, "server_not_configured", "DeepSeek 服务尚未完成配置");
  }
  const body = await readJson(request);
  const messages = validateMessages(body.messages);
  const limits = limitsFor(env);
  const day = todayUtc();
  const reserved = await env.DB.prepare(
    `INSERT INTO usage_daily (user_id, day, requests, prompt_tokens, completion_tokens, total_tokens)
     VALUES (?, ?, 1, 0, 0, 0)
     ON CONFLICT(user_id, day) DO UPDATE SET requests = usage_daily.requests + 1
     WHERE usage_daily.requests < ? AND usage_daily.total_tokens < ?
     RETURNING requests, prompt_tokens, completion_tokens, total_tokens`,
  )
    .bind(user.id, day, limits.requests, limits.tokens)
    .first();
  if (!reserved) {
    throw new HttpError(429, "quota_exceeded", "今日 DeepSeek 额度已用完，请明天再试");
  }

  const model = ALLOWED_MODELS.has(String(env.DEEPSEEK_MODEL || "").trim())
    ? String(env.DEEPSEEK_MODEL).trim()
    : DEFAULT_MODEL;
  const thinkingEnabled = String(env.DEEPSEEK_THINKING || "disabled").toLowerCase() === "enabled";
  const systemPrompt = String(env.DEEPSEEK_SYSTEM_PROMPT || "").trim() || DEFAULT_SYSTEM_PROMPT;
  const upstreamPayload = {
    model,
    messages: [{ role: "system", content: systemPrompt }, ...messages],
    max_tokens: limits.maxOutputTokens,
    thinking: { type: thinkingEnabled ? "enabled" : "disabled" },
    stream: false,
    user_id: `nexus_${user.id}`,
  };
  if (!thinkingEnabled) {
    upstreamPayload.temperature = 0.3;
  }

  const baseUrl = String(env.DEEPSEEK_API_BASE || "https://api.deepseek.com").replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limits.timeoutMs);
  let upstream;
  try {
    upstream = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.DEEPSEEK_API_KEY}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(upstreamPayload),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    await refundRequest(env, user.id, day);
    if (error?.name === "AbortError") {
      throw new HttpError(504, "upstream_timeout", "DeepSeek 响应超时，请稍后重试");
    }
    throw new HttpError(502, "upstream_unreachable", "暂时无法连接 DeepSeek，请稍后重试");
  }
  clearTimeout(timer);

  if (!upstream.ok) {
    await refundRequest(env, user.id, day);
    console.error("deepseek_upstream_error", { status: upstream.status, userId: user.id });
    if (upstream.status === 429) {
      throw new HttpError(503, "upstream_busy", "DeepSeek 当前繁忙，请稍后再试");
    }
    if (upstream.status === 401 || upstream.status === 403) {
      throw new HttpError(503, "upstream_auth", "DeepSeek 服务配置异常，请联系管理员");
    }
    if (upstream.status === 402) {
      throw new HttpError(503, "upstream_balance", "DeepSeek 服务余额不足，请联系管理员");
    }
    throw new HttpError(502, "upstream_error", "DeepSeek 服务暂时不可用，请稍后重试");
  }

  let data;
  try {
    data = await upstream.json();
  } catch {
    await refundRequest(env, user.id, day);
    throw new HttpError(502, "upstream_invalid", "DeepSeek 返回格式异常");
  }
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const reply = typeof choice?.message?.content === "string" ? choice.message.content.trim() : "";
  if (!reply) {
    await refundRequest(env, user.id, day);
    throw new HttpError(502, "upstream_empty", "DeepSeek 没有返回有效内容");
  }
  const promptTokens = Math.max(0, Number(data?.usage?.prompt_tokens) || 0);
  const completionTokens = Math.max(0, Number(data?.usage?.completion_tokens) || 0);
  const totalTokens = Math.max(
    0,
    Number(data?.usage?.total_tokens) || promptTokens + completionTokens,
  );
  try {
    await env.DB.prepare(
      `UPDATE usage_daily
       SET prompt_tokens = prompt_tokens + ?, completion_tokens = completion_tokens + ?, total_tokens = total_tokens + ?
       WHERE user_id = ? AND day = ?`,
    )
      .bind(promptTokens, completionTokens, totalTokens, user.id, day)
      .run();
  } catch (error) {
    console.error("usage_update_failed", error?.message || String(error));
  }
  const usage = await usageFor(env, user.id);
  return jsonResponse({
    reply,
    model: typeof data.model === "string" ? data.model : model,
    finishReason: choice?.finish_reason || "stop",
    truncated: choice?.finish_reason === "length",
    usage: {
      promptTokens,
      completionTokens,
      totalTokens,
    },
    quota: quotaFor(env, usage),
  });
}

async function routeRequest(request, env) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  if (method === "GET" && url.pathname === "/api/health") {
    return jsonResponse({ ok: true, service: "nexus-api" });
  }
  if (method === "POST" && url.pathname === "/api/auth/register") return register(request, env);
  if (method === "POST" && url.pathname === "/api/auth/login") return login(request, env);
  if (method === "POST" && url.pathname === "/api/auth/logout") return logout(request, env);
  if (method === "GET" && url.pathname === "/api/auth/me") return me(request, env);
  if (method === "POST" && url.pathname === "/api/deepseek") return deepseek(request, env);
  throw new HttpError(404, "not_found", "接口不存在");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const allowedOrigins = parseAllowedOrigins(env, url);
    const cors = corsHeadersFor(request, allowedOrigins);
    if (!cors.allowed) {
      return errorResponse(new HttpError(403, "origin_not_allowed", "请求来源不被允许"));
    }
    if (request.method.toUpperCase() === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors.headers,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "Authorization, Content-Type",
          "access-control-max-age": "86400",
          vary: "Origin",
        },
      });
    }
    try {
      const response = await routeRequest(request, env);
      for (const [key, value] of Object.entries(cors.headers)) response.headers.set(key, value);
      return response;
    } catch (error) {
      if (error instanceof HttpError) return errorResponse(error, cors.headers);
      console.error("unhandled_worker_error", error?.message || String(error));
      return errorResponse(new HttpError(500, "internal_error", "服务内部错误，请稍后重试"), cors.headers);
    }
  },
};
