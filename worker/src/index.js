// Cloudflare Worker: a tiny proxy between the portfolio chatbot and the LLM API.
// The API key and endpoint live ONLY in Worker secrets (never in the repo or the page).
//
// Secrets (set with `wrangler secret put`): LLM_API_KEY, LLM_BASE_URL
// Vars (wrangler.toml): ALLOWED_ORIGINS, LLM_MODEL, MAX_TOKENS, RATE_PER_MIN

const MAX_MESSAGES = 14;
const MAX_SYSTEM_CHARS = 8000;
const MAX_TOTAL_CHARS = 40000;

const hits = new Map(); // best-effort, per-isolate rate limiter (see README for the stronger one)

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function rateLimited(ip, limit) {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const h = hits.get(ip);
  if (!h || now > h.reset) { hits.set(ip, { n: 1, reset: now + 60000 }); return false; }
  return ++h.n > limit;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    const cors = {
      "Access-Control-Allow-Origin": originOk ? origin : (allowed[0] || ""),
      "Vary": "Origin",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
    };

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    if (url.pathname !== "/chat" || request.method !== "POST") return json({ error: "Not found" }, 404, cors);
    if (!originOk) return json({ error: "Origin not allowed" }, 403, cors);
    if (!env.LLM_API_KEY || !env.LLM_BASE_URL || !env.LLM_MODEL) {
      return json({ error: "Server not configured" }, 500, cors);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (rateLimited(ip, Number(env.RATE_PER_MIN) || 8)) return json({ error: "Too many requests" }, 429, cors);

    let body;
    try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400, cors); }

    const system = body && body.system;
    const messages = body && body.messages;
    if (typeof system !== "string" || !system || system.length > MAX_SYSTEM_CHARS) return json({ error: "Invalid system prompt" }, 400, cors);
    if (!Array.isArray(messages) || !messages.length || messages.length > MAX_MESSAGES) return json({ error: "Invalid messages" }, 400, cors);

    let total = system.length;
    for (const m of messages) {
      if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") return json({ error: "Invalid message" }, 400, cors);
      total += m.content.length;
    }
    if (total > MAX_TOTAL_CHARS) return json({ error: "Request too large" }, 413, cors);

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 55000);
    try {
      const upstream = await fetch(env.LLM_BASE_URL.replace(/\/+$/, "") + "/chat/completions", {
        method: "POST",
        signal: ctl.signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.LLM_API_KEY}` },
        body: JSON.stringify({
          model: env.LLM_MODEL,
          temperature: 0.2,
          max_tokens: Number(env.MAX_TOKENS) || 700,
          messages: [{ role: "system", content: system }, ...messages.map((m) => ({ role: m.role, content: m.content }))],
        }),
      });
      const data = await upstream.json().catch(() => ({}));
      if (!upstream.ok) return json({ error: "Upstream error" }, 502, cors); // never leak upstream details
      const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (!content) return json({ error: "Empty answer" }, 502, cors);
      return json({ content }, 200, cors);
    } catch {
      return json({ error: "Upstream unreachable" }, 502, cors);
    } finally {
      clearTimeout(timer);
    }
  },
};
