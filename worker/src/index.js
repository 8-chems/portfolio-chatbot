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

async function verifyGoogleToken(request, env) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  const idToken = auth.slice(7).trim();
  if (!idToken || !env.GOOGLE_CLIENT_ID) return null;
  try {
    const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
    if (!r.ok) return null;
    const data = await r.json();
    if (data.aud !== env.GOOGLE_CLIENT_ID) return null;
    if (String(data.email_verified) !== "true") return null;
    if (!data.sub || !data.email) return null;
    return { sub: data.sub, email: data.email, name: data.name || data.email, picture: data.picture || "" };
  } catch {
    return null;
  }
}

async function recordVisitor(env, visitor, meta) {
  const now = new Date().toISOString();
  const record = {
    timestamp: now,
    email: visitor.email,
    name: visitor.name,
    sub: visitor.sub,
    event: meta.event,
    origin: meta.origin || "",
    source: meta.source || "portfolio",
    ...(meta.question ? { question: String(meta.question).slice(0, 300) } : {}),
    ...(meta.brief ? { brief: String(meta.brief).slice(0, 1000) } : {}),
    ...(meta.preset ? { preset: String(meta.preset).slice(0, 120) } : {}),
  };
  console.log("visitor:", JSON.stringify(record));
  if (env.VISITORS && typeof env.VISITORS.put === "function") {
    const key = `visit:${now}:${visitor.sub.slice(-8)}`;
    await env.VISITORS.put(key, JSON.stringify(record));
    await env.VISITORS.put(`latest:${visitor.email}`, JSON.stringify(record));
  }
  return record;
}

async function notifyDiscord(env, record) {
  if (!env.DISCORD_WEBHOOK_URL) return;
  const briefText = record.brief ? record.brief.slice(0, 950) : "(empty brief)";
  const presetLabel = record.preset ? `\`${record.preset}\`` : "`custom`";
  const payload = {
    embeds: [
      {
        title: "New Client Brief Test",
        color: 0x6366f1,
        fields: [
          { name: "Visitor", value: `${record.name}\n${record.email}`, inline: true },
          { name: "Preset", value: presetLabel, inline: true },
          { name: "Brief", value: briefText, inline: false },
        ],
        footer: { text: `${record.source} • GDPR-consented via Google Sign-In` },
        timestamp: record.timestamp,
      },
    ],
  };
  try {
    await fetch(env.DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error("discord notify failed:", err);
  }
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    const cors = {
      "Access-Control-Allow-Origin": originOk ? origin : (allowed[0] || ""),
      "Vary": "Origin",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
    };

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    if (!originOk) return json({ error: "Origin not allowed" }, 403, cors);

    if (url.pathname === "/identify" && request.method === "POST") {
      const visitor = await verifyGoogleToken(request, env);
      if (!visitor) return json({ error: "Invalid Google token" }, 401, cors);
      let body = {};
      try { body = await request.json(); } catch { /* optional */ }
      await recordVisitor(env, visitor, { event: "sign_in", origin, source: body.source || "ai-estimator" });
      return json({ ok: true, email: visitor.email, name: visitor.name }, 200, cors);
    }

    if (url.pathname === "/event" && request.method === "POST") {
      const visitor = await verifyGoogleToken(request, env);
      if (!visitor) return json({ error: "Invalid Google token" }, 401, cors);
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (rateLimited(ip, Number(env.RATE_PER_MIN) || 12)) return json({ error: "Too many requests" }, 429, cors);
      let body = {};
      try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400, cors); }
      const event = typeof body.event === "string" ? body.event : "";
      if (event !== "brief_test") return json({ error: "Unsupported event" }, 400, cors);
      const brief = typeof body.brief === "string" ? body.brief.trim() : "";
      const preset = typeof body.preset === "string" ? body.preset.trim() : "";
      const record = await recordVisitor(env, visitor, {
        event: "brief_test",
        origin,
        source: typeof body.source === "string" ? body.source : "ai-estimator",
        brief,
        preset,
      });
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(notifyDiscord(env, record));
      } else {
        await notifyDiscord(env, record);
      }
      return json({ ok: true }, 200, cors);
    }

    if (url.pathname !== "/chat" || request.method !== "POST") return json({ error: "Not found" }, 404, cors);
    if (!env.LLM_API_KEY || !env.LLM_BASE_URL || !env.LLM_MODEL) {
      return json({ error: "Server not configured" }, 500, cors);
    }

    const visitor = await verifyGoogleToken(request, env);
    if (env.REQUIRE_AUTH === "true" && !visitor) {
      return json({ error: "Google sign-in required" }, 401, cors);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (rateLimited(ip, Number(env.RATE_PER_MIN) || 8)) return json({ error: "Too many requests" }, 429, cors);

    let body;
    try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400, cors); }

    const system = body && body.system;
    const messages = body && body.messages;
    if (typeof system !== "string" || !system || system.length > MAX_SYSTEM_CHARS) return json({ error: "Invalid system prompt" }, 400, cors);
    if (!Array.isArray(messages) || !messages.length || messages.length > MAX_MESSAGES) return json({ error: "Invalid messages" }, 400, cors);

    if (visitor) {
      const lastUser = [...messages].reverse().find((m) => m && m.role === "user");
      await recordVisitor(env, visitor, { event: "chat", origin, source: "ai-estimator", question: lastUser && lastUser.content });
    }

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
