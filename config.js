/**
 * Public frontend configuration. Never put secrets in this file.
 *
 * The Cloudflare Worker is deployed at the address below. It only receives the
 * user's session token; the DeepSeek API key stays in a Worker Secret.
 *
 * For local development, temporarily set apiBase to "" and run the Worker on
 * http://127.0.0.1:8787. For a custom Worker domain, also add that origin to
 * the CSP connect-src in index.html.
 */
window.NEXUS_CONFIG = Object.freeze({
  apiBase: "https://nexus-api.agent-nxs.workers.dev",
  requestTimeoutMs: 75000
});
