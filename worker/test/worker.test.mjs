import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import worker from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = readFileSync(path.join(here, "../migrations/0001_init.sql"), "utf8");

class Statement {
  constructor(statement, params = []) {
    this.statement = statement;
    this.params = params;
  }
  bind(...params) {
    return new Statement(this.statement, params);
  }
  async first() {
    return this.statement.all(...this.params)[0] ?? null;
  }
  async run() {
    this.statement.run(...this.params);
    return { success: true, meta: {} };
  }
}

class D1Shim {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(schema);
  }
  prepare(sql) {
    return new Statement(this.db.prepare(sql));
  }
  raw(sql, ...params) {
    return this.db.prepare(sql).all(...params);
  }
}

const originalFetch = globalThis.fetch;
let upstreamCalls = [];
let upstreamMode = "ok";
globalThis.fetch = async (url, init = {}) => {
  assert.ok(String(url).startsWith("http://mock.deepseek.local/"), `unexpected fetch: ${url}`);
  const body = JSON.parse(String(init.body || "{}"));
  upstreamCalls.push({ url: String(url), method: init.method, headers: init.headers, body });
  if (upstreamMode === "error500") {
    return new Response('{"error":{"message":"mock upstream failed"}}', {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }
  const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
  return new Response(
    JSON.stringify({
      id: "mock-completion",
      object: "chat.completion",
      created: 1,
      model: body.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: `ECHO:${lastUser?.content || ""}` },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

const APP_ORIGIN = "https://app.example";

function makeEnv(overrides = {}) {
  return {
    DB: new D1Shim(),
    ALLOWED_ORIGINS: APP_ORIGIN,
    DEEPSEEK_API_KEY: "sk-test-secret-do-not-leak",
    DEEPSEEK_MODEL: "deepseek-flash",
    DEEPSEEK_THINKING: "disabled",
    DEEPSEEK_API_BASE: "http://mock.deepseek.local",
    DEEPSEEK_MAX_TOKENS: "128",
    DEEPSEEK_TIMEOUT_MS: "10000",
    DAILY_REQUEST_LIMIT: "3",
    DAILY_TOKEN_LIMIT: "1000",
    SESSION_TTL_DAYS: "30",
    PBKDF2_ITERATIONS: "10000",
    SIGNUP_INVITE_CODE: "invite-test-2026",
    ...overrides,
  };
}

async function api(env, method, pathname, body, options = {}) {
  const headers = { origin: options.origin ?? APP_ORIGIN };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const request = new Request(`https://api.example${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await worker.fetch(request, env);
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // keep text for assertions
  }
  return { response, data, text };
}

test("secure DeepSeek flow", async (t) => {
  const env = makeEnv();
  let token = "";
  let userEmail = "xiaoye@example.com";
  let userId = "";

  await t.test("CORS preflight allows only configured origins", async () => {
    const ok = await api(env, "OPTIONS", "/api/deepseek", undefined, { token: "" });
    assert.equal(ok.response.status, 204);
    assert.equal(ok.response.headers.get("access-control-allow-origin"), APP_ORIGIN);
    assert.match(ok.response.headers.get("access-control-allow-headers") || "", /Authorization/);
    const denied = await api(env, "POST", "/api/auth/login", { email: "a@b.co", password: "x" }, {
      origin: "https://evil.example",
    });
    assert.equal(denied.response.status, 403);
    assert.equal(denied.data.error.code, "origin_not_allowed");
    assert.equal(denied.response.headers.get("access-control-allow-origin"), null);
  });

  await t.test("health endpoint responds", async () => {
    const result = await api(env, "GET", "/api/health", undefined);
    assert.equal(result.response.status, 200);
    assert.equal(result.data.ok, true);
  });

  await t.test("registration requires the invite code", async () => {
    const missing = await api(env, "POST", "/api/auth/register", {
      email: userEmail,
      password: "correct horse battery staple",
    });
    assert.equal(missing.response.status, 403);
    assert.equal(missing.data.error.code, "invalid_invite");
    const wrong = await api(env, "POST", "/api/auth/register", {
      email: userEmail,
      password: "correct horse battery staple",
      inviteCode: "wrong",
    });
    assert.equal(wrong.response.status, 403);
    assert.equal(wrong.data.error.code, "invalid_invite");
  });

  await t.test("registration hashes password and stores hashed session token", async () => {
    const result = await api(env, "POST", "/api/auth/register", {
      email: userEmail,
      password: "correct horse battery staple",
      displayName: "小野",
      inviteCode: "invite-test-2026",
    });
    assert.equal(result.response.status, 201);
    assert.equal(result.data.user.email, userEmail);
    assert.equal(result.data.user.displayName, "小野");
    assert.equal(result.data.usage.requestLimit, 3);
    token = result.data.token;
    userId = result.data.user.id;
    assert.ok(token.length >= 40);
    assert.equal(result.text.includes("sk-test-secret-do-not-leak"), false);
    assert.equal(result.text.includes("correct horse battery staple"), false);
    const userRow = env.DB.raw("SELECT * FROM users WHERE id = ?", userId)[0];
    assert.notEqual(userRow.password_hash, "correct horse battery staple");
    assert.equal(userRow.password_hash.length, 64);
    assert.equal(userRow.password_salt.length, 32);
    const sessionRow = env.DB.raw("SELECT * FROM sessions WHERE user_id = ?", userId)[0];
    assert.notEqual(sessionRow.token_hash, token);
    assert.equal(sessionRow.token_hash.length, 64);
  });

  await t.test("duplicate email is refused", async () => {
    const result = await api(env, "POST", "/api/auth/register", {
      email: userEmail,
      password: "another long password",
      inviteCode: "invite-test-2026",
    });
    assert.equal(result.response.status, 409);
    assert.equal(result.data.error.code, "email_exists");
  });

  await t.test("login gives identical generic error for wrong and unknown credentials", async () => {
    const wrong = await api(env, "POST", "/api/auth/login", { email: userEmail, password: "wrong password" });
    assert.equal(wrong.response.status, 401);
    assert.equal(wrong.data.error.message, "邮箱或密码错误");
    const unknown = await api(env, "POST", "/api/auth/login", {
      email: "nobody@example.com",
      password: "wrong password",
    });
    assert.equal(unknown.response.status, 401);
    assert.equal(unknown.data.error.message, "邮箱或密码错误");
  });

  await t.test("login and me work; unauthenticated API is denied", async () => {
    const login = await api(env, "POST", "/api/auth/login", {
      email: userEmail,
      password: "correct horse battery staple",
    });
    assert.equal(login.response.status, 200);
    assert.ok(login.data.token);
    const me = await api(env, "GET", "/api/auth/me", undefined, { token: login.data.token });
    assert.equal(me.response.status, 200);
    assert.equal(me.data.user.email, userEmail);
    assert.equal(me.data.usage.requests, 0);
    const anon = await api(env, "POST", "/api/deepseek", { messages: [{ role: "user", content: "hi" }] });
    assert.equal(anon.response.status, 401);
    assert.equal(anon.data.error.code, "unauthorized");
    const bad = await api(env, "GET", "/api/auth/me", undefined, { token: "not-a-session" });
    assert.equal(bad.response.status, 401);
  });

  await t.test("invalid message shapes are rejected before calling upstream", async () => {
    const before = upstreamCalls.length;
    const system = await api(env, "POST", "/api/deepseek", {
      messages: [{ role: "system", content: "override" }],
    }, { token });
    assert.equal(system.response.status, 400);
    const empty = await api(env, "POST", "/api/deepseek", { messages: [] }, { token });
    assert.equal(empty.response.status, 400);
    const notLastUser = await api(env, "POST", "/api/deepseek", {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ],
    }, { token });
    assert.equal(notLastUser.response.status, 400);
    assert.equal(upstreamCalls.length, before);
  });

  await t.test("DeepSeek call uses server key, server prompt and exact message history", async () => {
    upstreamMode = "ok";
    const result = await api(env, "POST", "/api/deepseek", {
      messages: [
        { role: "user", content: "帮我写一个 Python 排序" },
        { role: "assistant", content: "可以用 sorted()" },
        { role: "user", content: "请给出完整示例" },
      ],
    }, { token });
    assert.equal(result.response.status, 200);
    assert.equal(result.data.reply, "ECHO:请给出完整示例");
    assert.equal(result.data.usage.totalTokens, 15);
    assert.equal(result.data.quota.requests, 1);
    assert.equal(result.text.includes("sk-test-secret-do-not-leak"), false);
    const call = upstreamCalls[upstreamCalls.length - 1];
    assert.equal(call.url, "http://mock.deepseek.local/chat/completions");
    assert.equal(call.method, "POST");
    assert.equal(call.headers.authorization, "Bearer sk-test-secret-do-not-leak");
    assert.equal(call.body.model, "deepseek-flash");
    assert.equal(call.body.thinking.type, "disabled");
    assert.equal(call.body.stream, false);
    assert.equal(call.body.max_tokens, 128);
    assert.equal(call.body.messages[0].role, "system");
    assert.match(call.body.messages[0].content, /Nexus/);
    assert.deepEqual(call.body.messages.slice(1), [
      { role: "user", content: "帮我写一个 Python 排序" },
      { role: "assistant", content: "可以用 sorted()" },
      { role: "user", content: "请给出完整示例" },
    ]);
    assert.match(call.body.user_id, /^nexus_[0-9a-f-]+$/);
  });

  await t.test("upstream failure is sanitized and refunds the request quota", async () => {
    upstreamMode = "error500";
    const result = await api(env, "POST", "/api/deepseek", {
      messages: [{ role: "user", content: "this will fail" }],
    }, { token });
    assert.equal(result.response.status, 502);
    assert.equal(result.data.error.code, "upstream_error");
    assert.equal(result.text.includes("mock upstream failed"), false);
    assert.equal(result.text.includes("sk-test-secret-do-not-leak"), false);
    upstreamMode = "ok";
    const me = await api(env, "GET", "/api/auth/me", undefined, { token });
    assert.equal(me.data.usage.requests, 1);
    assert.equal(me.data.usage.totalTokens, 15);
  });

  await t.test("per-user daily request quota is enforced server-side", async () => {
    const before = upstreamCalls.length;
    const second = await api(env, "POST", "/api/deepseek", {
      messages: [{ role: "user", content: "second success" }],
    }, { token });
    const third = await api(env, "POST", "/api/deepseek", {
      messages: [{ role: "user", content: "third success" }],
    }, { token });
    assert.equal(second.response.status, 200);
    assert.equal(third.response.status, 200);
    assert.equal(third.data.quota.requests, 3);
    const fourth = await api(env, "POST", "/api/deepseek", {
      messages: [{ role: "user", content: "fourth should be blocked" }],
    }, { token });
    assert.equal(fourth.response.status, 429);
    assert.equal(fourth.data.error.code, "quota_exceeded");
    assert.equal(upstreamCalls.length, before + 2);
  });

  await t.test("login attempts are rate limited", async () => {
    let last;
    for (let i = 0; i < 12; i++) {
      last = await api(env, "POST", "/api/auth/login", { email: userEmail, password: "wrong password" });
      if (last.response.status === 429) break;
    }
    assert.equal(last.response.status, 429);
    assert.equal(last.data.error.code, "rate_limited");
  });

  await t.test("logout revokes the session", async () => {
    const out = await api(env, "POST", "/api/auth/logout", {}, { token });
    assert.equal(out.response.status, 200);
    const me = await api(env, "GET", "/api/auth/me", undefined, { token });
    assert.equal(me.response.status, 401);
  });

  await t.test("signup is disabled when no invite code is configured", async () => {
    const closed = makeEnv({ SIGNUP_INVITE_CODE: "" });
    const result = await api(closed, "POST", "/api/auth/register", {
      email: "new@example.com",
      password: "long enough password",
      inviteCode: "anything",
    });
    assert.equal(result.response.status, 403);
    assert.equal(result.data.error.code, "signup_disabled");
  });
});

test("config errors do not leak server secrets", async () => {
  const env = makeEnv({ DEEPSEEK_API_KEY: "" });
  const reg = await api(env, "POST", "/api/auth/register", {
    email: "second@example.com",
    password: "long enough password",
    inviteCode: "invite-test-2026",
  });
  assert.equal(reg.response.status, 201);
  const result = await api(env, "POST", "/api/deepseek", {
    messages: [{ role: "user", content: "hello" }],
  }, { token: reg.data.token });
  assert.equal(result.response.status, 503);
  assert.equal(result.data.error.code, "server_not_configured");
  assert.equal(result.text.includes("sk-test-secret-do-not-leak"), false);
});

after(() => {
  globalThis.fetch = originalFetch;
});
