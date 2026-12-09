/* Portfolio chatbot — single entry point.
 *   <script src="/assets/chatbot/chatbot.js" defer></script>
 * Only this file + the CSS load at page start; everything else is lazy. */
(() => {
  const SCRIPT = document.currentScript;
  const SRC = SCRIPT && SCRIPT.src;
  if (!SRC || window.__cbLoaded) return;
  window.__cbLoaded = true;

  const DIR = new URL("./", SRC).href;          // …/assets/chatbot/
  const aiAttr = SCRIPT.getAttribute("data-ai-root");
  const ROOT = aiAttr
    ? (aiAttr.endsWith("/") ? aiAttr : aiAttr + "/")
    : new URL("../../", SRC).href;              // site root (ai/ lives here)

  const store = {
    get: (k) => { try { return sessionStorage.getItem("cb_" + k); } catch { return null; } },
    set: (k, v) => { try { sessionStorage.setItem("cb_" + k, v); } catch { /* private mode */ } },
    del: (k) => { try { sessionStorage.removeItem("cb_" + k); } catch { /* ignore */ } },
  };

  const S = { open: false, busy: false, recruiter: false, cfg: null, mods: null,
              retriever: null, llm: null, history: [], booted: false };

  // ---------- DOM ----------
  const link = document.createElement("link");
  link.rel = "stylesheet"; link.href = DIR + "chatbot.css";
  document.head.appendChild(link);

  const root = document.createElement("div");
  root.className = "cb-root";
  root.innerHTML = `
    <button class="cb-launcher" aria-label="Open chat assistant" aria-expanded="false">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>
    </button>
    <section class="cb-panel" role="dialog" aria-label="Chat assistant" aria-hidden="true">
      <header class="cb-head">
        <div class="cb-title"><b>AI assistant</b><small>Answers from a documented profile</small></div>
        <button class="cb-pill" data-a="recruiter" aria-pressed="false" title="Paste a job description to compare">Recruiter</button>
        <button data-a="settings" aria-label="Settings" title="API key & model">⚙</button>
        <button data-a="min" aria-label="Minimize" title="Minimize">–</button>
        <button data-a="close" aria-label="Close and reset" title="Close and reset">×</button>
      </header>
      <div class="cb-warn" role="note">⚠️ Experimental preview: uses a lightweight model and data sources under review, so answers may be incomplete or inaccurate.</div>
      <div class="cb-messages" aria-live="polite"></div>
      <div class="cb-suggest"></div>
      <div class="cb-foot">AI can make mistakes. Your questions are sent to a language-model service to write the answer.</div>
      <form class="cb-form">
        <textarea rows="1" placeholder="Ask a question…" aria-label="Message"></textarea>
        <button class="cb-send" type="submit">Send</button>
      </form>
      <div class="cb-settings">
        <label>Provider <select data-f="provider"></select></label>
        <label>Model <input data-f="model" autocomplete="off" spellcheck="false"></label>
        <label>Your API key <input data-f="key" type="password" autocomplete="off" placeholder="sk-…"></label>
        <div class="cb-row">
          <button class="cb-primary" data-a="save">Save for this session</button>
          <button data-a="remove">Remove key</button>
          <button data-a="back">Back</button>
        </div>
        <p data-f="status"></p>
        <p>Your key stays in this browser tab (sessionStorage), is sent only to the provider you choose, and is gone when the tab closes. API usage is billed to the key's owner — you. The free assistant needs no key. If it is unavailable and you set no key, you get the most relevant passages instead of a written answer.</p>
      </div>
    </section>`;
  document.body.appendChild(root);

  const $ = (sel) => root.querySelector(sel);
  const launcher = $(".cb-launcher"), panel = $(".cb-panel"), msgs = $(".cb-messages");
  const suggest = $(".cb-suggest"), form = $(".cb-form"), input = $("textarea");
  const sendBtn = $(".cb-send"), settings = $(".cb-settings");

  // ---------- helpers ----------
  const scroll = () => { msgs.scrollTop = msgs.scrollHeight; };

  function addMsg(kind, text, sources = null) {
    const el = document.createElement("div");
    el.className = "cb-msg " + (kind === "user" ? "cb-user" : kind === "error" ? "cb-err" : "cb-bot");
    if (kind === "bot" && S.mods) {
      el.innerHTML = S.mods.md.renderMarkdown(text); // renderer escapes HTML first
      if (sources && sources.length) {
        const box = document.createElement("details");
        box.className = "cb-sources";
        box.open = true;
        const sum = document.createElement("summary");
        sum.textContent = `Sources (${sources.length})`;
        const ul = document.createElement("ul");
        for (const d of sources) {
          const li = document.createElement("li");
          if (d.url && /^https?:\/\//i.test(d.url)) {
            const a = document.createElement("a");
            a.href = d.url; a.target = "_blank"; a.rel = "noopener noreferrer";
            a.textContent = d.title;
            li.appendChild(a);
          } else {
            li.appendChild(document.createTextNode(d.title));
          }
          if (d.category) {
            const tag = document.createElement("span");
            tag.textContent = ` (${d.category})`;
            li.appendChild(tag);
          }
          ul.appendChild(li);
        }
        box.append(sum, ul);
        el.appendChild(box);
      }
    } else el.textContent = text;                                                    // never innerHTML for raw text
    msgs.appendChild(el); scroll();
    return el;
  }

  function typing(label) {
    const el = document.createElement("div");
    el.className = "cb-msg cb-bot cb-typing";
    el.innerHTML = '<span class="cb-dots"><i></i><i></i><i></i></span><span class="cb-label"></span>';
    el.querySelector(".cb-label").textContent = label || "";
    msgs.appendChild(el); scroll();
    return { remove: () => el.remove(), set: (t) => { el.querySelector(".cb-label").textContent = t; } };
  }

  function persist() { store.set("history", JSON.stringify(S.history.slice(-40))); }

  // ---------- boot (first open) ----------
  async function boot() {
    if (S.booted) return;
    S.booted = true;
    const t = typing("Loading…");
    try {
      const [md, kl, vs, api] = await Promise.all([
        import(DIR + "markdown-renderer.js"), import(DIR + "knowledge-loader.js"),
        import(DIR + "vector-search.js"), import(DIR + "api-client.js")]);
      S.mods = { md, kl, vs, api };
      S.cfg = await kl.loadConfig(ROOT);
      const kb = await kl.loadKnowledge(ROOT, S.cfg);
      S.retriever = new vs.Retriever(kb);
      S.llm = new api.LLMClient(S.cfg.llm);
      $(".cb-title b").textContent = `${S.cfg.owner}'s AI assistant`;
      fillSettings();
      t.remove();
      const saved = JSON.parse(store.get("history") || "[]");
      if (saved.length) {
        S.history = saved;
        saved.forEach((m) => addMsg(m.role === "user" ? "user" : "bot", m.content));
      } else {
        addMsg("bot", S.cfg.welcome);
        S.cfg.suggestions.forEach((q) => {
          const b = document.createElement("button");
          b.type = "button"; b.textContent = q;
          b.addEventListener("click", () => send(q));
          suggest.appendChild(b);
        });
      }
    } catch (e) {
      console.error("[chatbot] failed to start:", e);
      t.remove(); S.booted = false;
      addMsg("error", "The assistant couldn't load. Please try again later.");
    }
  }

  // ---------- retrieval ----------
  async function retrieve(text) {
    const r = S.cfg.retrieval;
    if (!S.recruiter) return S.retriever.search(text, r.top_k, r.min_score);
    // Recruiter mode: split the job description into chunks, retrieve per chunk, merge.
    const lines = text.split(/\n+|(?<=[.;:])\s+/).map((s) => s.trim()).filter((s) => s.length > 25);
    const size = Math.max(1, Math.ceil(lines.length / r.recruiter_chunks));
    const chunks = [];
    for (let i = 0; i < lines.length; i += size) chunks.push(lines.slice(i, i + size).join(" ").slice(0, 600));
    const best = new Map();
    for (const c of chunks.length ? chunks : [text.slice(0, 600)]) {
      for (const d of await S.retriever.search(c, r.recruiter_k_per_chunk, r.min_score, null)) {
        if (!best.has(d.id) || best.get(d.id).score < d.score) best.set(d.id, d);
      }
    }
    return [...best.values()].sort((a, b) => b.score - a.score).slice(0, r.recruiter_max_docs);
  }

  const contextBlock = (docs) => docs.length
    ? docs.map((d, i) => `[${i + 1}] (${d.category}) ${d.title}${d.url ? `\nURL: ${d.url}` : ""}\n${d.text}`).join("\n\n")
    : "(No relevant passages were found in the knowledge base.)";

  function offlineAnswer(docs) {
    if (!docs.length) return "I couldn't find anything relevant in the knowledge base for that question.";
    const items = docs.slice(0, 3).map((d) => {
      const body = d.text.length > 320 ? d.text.slice(0, 320).trimEnd() + "…" : d.text;
      return `**${d.title}** (${d.category})\n\n${body}${d.url ? `\n\n[Source](${d.url})` : ""}`;
    });
    return `Here are the most relevant entries from the knowledge base:\n\n${items.join("\n\n---\n\n")}\n\n*Written answers are not available right now. You can add your own API key in ⚙ to enable them.*`;
  }

  // ---------- search model: consent + progress ----------
  const needsModel = () => {
    const r = S.retriever;
    return !!(r.vectors && r.vectors.browser_model) && !r.extractor && !r._tried;
  };
  const modelCached = () => { try { return localStorage.getItem("cb_model_ready") === "1"; } catch { return false; } };

  function askConsent() {
    return new Promise((resolve) => {
      const mb = S.cfg.retrieval.model_size_mb || 23;
      const el = document.createElement("div");
      el.className = "cb-msg cb-bot cb-notice";
      el.innerHTML = '<p></p><div class="cb-choices"><button type="button" class="cb-primary" data-v="1"></button><button type="button" data-v="0">Use basic search</button></div>';
      el.querySelector("p").textContent =
        `To understand your question by meaning, I need to download a small search model (~${mb} MB). ` +
        "It's saved in your browser, so this happens only once. Or I can use basic keyword search instead (less accurate, no download).";
      el.querySelector(".cb-primary").textContent = `Download (~${mb} MB)`;
      el.addEventListener("click", (e) => {
        const b = e.target.closest("[data-v]");
        if (!b) return;
        el.remove(); resolve(b.dataset.v === "1");
      });
      msgs.appendChild(el); scroll();
    });
  }

  async function prepareModel() {
    const r = S.retriever;
    r._tried = true;                                   // ask / try only once per session
    if (!modelCached() && !(await askConsent())) return; // declined → keyword search
    const el = document.createElement("div");
    el.className = "cb-msg cb-bot cb-load";
    el.innerHTML = '<div class="cb-label"></div><div class="cb-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i></i></div>';
    msgs.appendChild(el); scroll();
    const label = el.querySelector(".cb-label"), bar = el.querySelector(".cb-bar"), fill = bar.firstElementChild;
    label.textContent = "Preparing search model…";
    const files = {};
    const onProgress = (p) => {
      if (p.status === "progress" && p.total) {
        files[p.file] = { l: p.loaded, t: p.total };
        let l = 0, tot = 0;
        for (const f of Object.values(files)) { l += f.l; tot += f.t; }
        const pct = Math.min(100, Math.round((l / tot) * 100));
        fill.style.width = pct + "%"; bar.setAttribute("aria-valuenow", String(pct));
        label.textContent = `Downloading search model… ${(l / 1e6).toFixed(1)} / ${(tot / 1e6).toFixed(1)} MB (${pct}%)`;
      }
    };
    await r.init(null, DIR + "models/", onProgress);
    if (r.mode === "semantic") {
      try { localStorage.setItem("cb_model_ready", "1"); } catch { /* ignore */ }
      el.remove();
    } else {
      el.className = "cb-msg cb-err";
      el.textContent = "Couldn't load the search model, so I'll use basic keyword search.";
    }
  }

  // ---------- send ----------
  async function send(text) {
    text = (text || "").trim();
    if (S.busy || !text || !S.booted || !S.cfg) return;
    S.busy = true; sendBtn.disabled = true; suggest.innerHTML = "";
    addMsg("user", text);
    let t = typing("Searching the knowledge base…");
    try {
      if (needsModel()) {
        t.remove();
        await prepareModel();
        t = typing("Searching the knowledge base…");
      }
      const docs = await retrieve(text);
      const provider = store.get("provider") || S.cfg.llm.default_provider;
      const usesProxy = provider === "proxy";
      const key = store.get("key");
      const proxyOk = /^https:\/\//.test(S.cfg.llm.proxy_url || "");
      let answer;
      if (usesProxy ? !proxyOk : !key) {
        answer = offlineAnswer(docs);
      } else {
        const model = store.get("model") || S.cfg.llm.providers[provider].default_model;
        const system = (S.recruiter ? S.cfg.system_prompt.concat(S.cfg.recruiter_prompt) : S.cfg.system_prompt).join("\n");
        const turns = S.history.slice(-S.cfg.llm.history_turns * 2)
          .map((m) => ({ role: m.role, content: m.content.slice(0, 1500) }));
        const user = `Context passages:\n${contextBlock(docs)}\n\n${S.recruiter ? "Job description" : "Question"}:\n${text}`;
        t.set("Thinking…");
        answer = await S.llm.chat({ provider, key, model, system, messages: [...turns, { role: "user", content: user }] });
        if (!answer.trim()) throw new Error("The model returned an empty answer. Please try again.");
      }
      t.remove();
      S.history.push({ role: "user", content: text }, { role: "assistant", content: answer });
      persist();
      addMsg("bot", answer, docs);
    } catch (e) {
      t.remove(); addMsg("error", e.message || "Something went wrong.");
    } finally {
      S.busy = false; sendBtn.disabled = false; input.focus();
    }
  }

  // ---------- settings ----------
  function fillSettings() {
    const sel = settings.querySelector('[data-f="provider"]');
    sel.innerHTML = "";
    for (const [id, p] of Object.entries(S.cfg.llm.providers)) {
      const o = document.createElement("option"); o.value = id; o.textContent = p.label; sel.appendChild(o);
    }
    sel.value = store.get("provider") || S.cfg.llm.default_provider;
    settings.querySelector('[data-f="model"]').value = store.get("model") || S.cfg.llm.providers[sel.value].default_model;
    const sync = () => {
      const isProxy = sel.value === "proxy";
      settings.querySelector('[data-f="model"]').closest("label").hidden = isProxy;
      settings.querySelector('[data-f="key"]').closest("label").hidden = isProxy;
      settings.querySelector('[data-f="status"]').textContent = isProxy
        ? "Free assistant: no key needed." : (store.get("key") ? "A key is set for this session." : "No key set.");
    };
    sel.onchange = () => { settings.querySelector('[data-f="model"]').value = S.cfg.llm.providers[sel.value].default_model; sync(); };
    sync();
  }

  function settingsAction(a) {
    const f = (n) => settings.querySelector(`[data-f="${n}"]`);
    if (a === "save") {
      const key = f("key").value.trim();
      store.set("provider", f("provider").value);
      store.set("model", f("model").value.trim());
      if (key) store.set("key", key);
      f("key").value = "";
      f("status").textContent = f("provider").value === "proxy" ? "Saved: free assistant." : (store.get("key") ? "Saved for this session." : "No key set.");
    } else if (a === "remove") {
      store.del("key"); f("key").value = ""; f("status").textContent = "Key removed.";
    } else if (a === "back") settings.classList.remove("cb-show");
  }

  // ---------- open / close ----------
  function setOpen(v) {
    S.open = v;
    panel.classList.toggle("cb-open", v);
    panel.setAttribute("aria-hidden", String(!v));
    launcher.setAttribute("aria-expanded", String(v));
    launcher.classList.toggle("cb-hide-mobile", v);
    if (v) { boot().then(() => input.focus()); }
  }

  function reset() {
    S.history = []; store.del("history"); msgs.innerHTML = ""; suggest.innerHTML = "";
    settings.classList.remove("cb-show"); S.booted = false; setRecruiter(false);
  }

  function setRecruiter(v) {
    S.recruiter = v;
    const b = root.querySelector('[data-a="recruiter"]');
    b.setAttribute("aria-pressed", String(v));
    input.rows = v ? 5 : 1;
    input.placeholder = v ? "Paste a job description…" : "Ask a question…";
    if (v && S.booted) addMsg("bot", "**Recruiter mode on.** Paste a job description and I'll compare it with the documented experience, noting anything I can't verify.");
  }

  // ---------- events ----------
  launcher.addEventListener("click", () => setOpen(!S.open));
  root.addEventListener("click", (e) => {
    const a = e.target.closest("[data-a]")?.dataset.a;
    if (!a) return;
    if (a === "min") setOpen(false);
    else if (a === "close") { setOpen(false); reset(); }
    else if (a === "settings") settings.classList.toggle("cb-show");
    else if (a === "recruiter") setRecruiter(!S.recruiter);
    else settingsAction(a);
  });
  form.addEventListener("submit", (e) => { e.preventDefault(); const v = input.value; input.value = ""; input.style.height = ""; send(v); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !S.recruiter) { e.preventDefault(); form.requestSubmit(); }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && S.open) setOpen(false); });
})();
