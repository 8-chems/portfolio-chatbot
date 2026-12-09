// Provider abstraction for direct browser calls (BYOK). Keys are passed in per
// call, never stored here and never logged.
const PROVIDERS = {
  // Free mode: no visitor key. The Worker holds the real key server-side.
  proxy: {
    async call({ proxyUrl, system, messages, signal }) {
      const r = await fetch(proxyUrl, {
        method: "POST", signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ system, messages }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error({
          403: "This site isn't allowed to use the assistant.",
          413: "That message is too long. Please shorten it.",
          429: "Too many requests. Please wait a minute and try again.",
        }[r.status] || "The assistant is temporarily unavailable. Please try again later.");
      }
      return data.content || "";
    },
  },
  openai: {
    async call({ key, model, system, messages, temperature, maxTokens, signal }) {
      const r = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST", signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model, temperature, max_completion_tokens: maxTokens,
          messages: [{ role: "system", content: system }, ...messages],
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw httpError(r.status, data?.error?.message);
      return data.choices?.[0]?.message?.content || "";
    },
  },
  anthropic: {
    async call({ key, model, system, messages, temperature, maxTokens, signal }) {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST", signal,
        headers: {
          "Content-Type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify({ model, system, messages, temperature, max_tokens: maxTokens }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw httpError(r.status, data?.error?.message);
      return (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    },
  },
};

function httpError(status, msg) {
  const hint = {
    401: "The API key was rejected. Check it in ⚙ settings.",
    403: "The API key doesn't have access to this model.",
    404: "Model not found. Check the model name in ⚙ settings.",
    429: "Rate limit or quota reached on your API key. Try again shortly.",
  }[status];
  return new Error(hint || `The provider returned an error (${status}). ${msg ? msg.slice(0, 160) : ""}`);
}

export class LLMClient {
  constructor(cfg) { this.cfg = cfg; this.last = 0; }

  async chat({ provider, key, model, system, messages }) {
    const impl = PROVIDERS[provider];
    if (!impl) throw new Error(`Unknown provider: ${provider}`);
    const wait = this.cfg.throttle_ms - (Date.now() - this.last);
    if (wait > 0) throw new Error(`Please wait ${Math.ceil(wait / 1000)}s before sending another message.`);
    this.last = Date.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 60000);
    try {
      return await impl.call({
        proxyUrl: this.cfg.proxy_url, key, model, system, messages,
        temperature: this.cfg.temperature, maxTokens: this.cfg.max_tokens, signal: ctl.signal,
      });
    } catch (e) {
      if (e.name === "AbortError") throw new Error("The request timed out. Please try again.");
      if (e instanceof TypeError) throw new Error("Network error: couldn't reach the provider.");
      throw e;
    } finally { clearTimeout(timer); }
  }
}
