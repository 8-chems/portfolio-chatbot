# Portfolio AI chatbot — complete setup guide

A chatbot widget for a GitHub Pages portfolio. Visitors ask questions about your background; the
bot retrieves the relevant facts from a static knowledge base and a language model writes the answer.
**The portfolio stays 100 % static on GitHub Pages.** The only server-side piece is one tiny free
Cloudflare Worker that keeps the language-model key secret so visitors don't need their own key.

---

## 0. How it works (read this once)

```
Visitor's browser (GitHub Pages)                          Cloudflare Worker (free)        LLM service
 ┌────────────────────────────────────────────┐
 │ 1. question                                │
 │ 2. embed question with a small model that  │
 │    runs IN the browser (downloaded once)   │
 │ 3. cosine similarity vs ai/embeddings/     │
 │    vectors.json  -> top matching passages  │
 │ 4. send question + passages ───────────────┼──────►  adds the secret key  ─────────►  answer
 │ 5. render answer (safe Markdown)  ◄────────┼────────  returns {content}  ◄──────────
 └────────────────────────────────────────────┘
```

- **Knowledge base**: JSON files you write (`ai/knowledge/*.json`). Nothing is invented; the bot is told to use only retrieved passages.
- **Embeddings**: computed once on your computer and saved as `ai/embeddings/vectors.json`.
- **Search model**: a ~23 MB model, hosted in your repo, downloaded by the visitor once (with a consent notice and progress bar), then cached.
- **Worker**: holds the API key and endpoint as *secrets*. The page never sees them.
- **Fallbacks**: if the model isn't downloaded → keyword (BM25) search. If the Worker is down/not configured → the bot shows the matching passages instead of a written answer. Visitors can also use their own OpenAI/Anthropic key from the ⚙ panel.

> **Why not put the key in GitHub secrets/variables?** On GitHub Pages the site is static files. Anything
> placed into those files is public, whoever can open DevTools can read it. Repository secrets only exist
> inside GitHub Actions, and anything an Action writes into a published file becomes public. The key must
> live on a server you control; the Worker is that server (free, ~40 lines).

---

## 1. Prerequisites

| Tool | Why | Check |
|---|---|---|
| Git + a GitHub account | your portfolio repo | `git --version` |
| Python 3.9+ | build knowledge/embeddings | `python3 --version` |
| Node.js 18+ | deploy the Worker | `node --version` |
| A free Cloudflare account | host the Worker | https://dash.cloudflare.com/sign-up |
| An LLM API reachable from the **public internet** with an OpenAI-compatible `/chat/completions` route | the answers | see step 7.5 |

---

## 2. What is in this zip

```
assets/chatbot/        the widget (JS + CSS). chatbot.js is the only file you include in HTML
  chatbot.js           UI, state, recruiter mode, model download notice + progress bar
  chatbot.css          styles, all prefixed .cb- (cannot affect your portfolio)
  vector-search.js     in-browser embeddings + cosine search (+ BM25 fallback)
  api-client.js        providers: proxy (default), openai, anthropic; throttling; errors
  knowledge-loader.js  loads config + knowledge (browser-cached)
  markdown-renderer.js XSS-safe Markdown
  models/              (you create it in step 5) the search model files
ai/
  config.json          texts, suggestions, prompts, limits, proxy_url  <- you edit this
  knowledge/           (you create) your documents
  embeddings/          (generated) vectors.json
scripts/
  generate_embeddings.py   knowledge JSON -> vectors.json (run locally)
  download_model.py        downloads the browser search model into the repo
worker/                the Cloudflare Worker (proxy) + wrangler.toml
.gitignore  .env.example
```

---

## 3. Copy the files into your portfolio repo

```bash
git clone https://github.com/8-chems/8-chems.github.io.git
cd 8-chems.github.io
# unzip portfolio-chatbot.zip somewhere, then copy its content INTO the repo root:
cp -r /path/to/unzipped/assets  /path/to/unzipped/ai  /path/to/unzipped/scripts  /path/to/unzipped/worker .
cp /path/to/unzipped/.gitignore .      # if you already have a .gitignore, MERGE the lines instead
cp /path/to/unzipped/.env.example .
```

If your repo already has an `assets/` folder, just merge: the chatbot only adds `assets/chatbot/`.
Check that `git status` lists only new files (nothing of your portfolio is modified yet).

## 4. Add the one script tag

In `index.html`, right before `</body>`:

```html
<script src="/assets/chatbot/chatbot.js" defer></script>
```

- The path starts with `/` because your site is a *user site* served from the domain root
  (`https://8-chems.github.io/`). If you ever move it to a project site
  (`.../my-repo/`), use a relative path instead (`assets/chatbot/chatbot.js`); the widget finds
  its own folder automatically.
- Add the same line to other pages (e.g. a separate CV page) where you want the bot.
- Nothing else in your portfolio is touched; the widget injects its own button and CSS.

---

## 5. Build the knowledge base

### 5.1 Write the documents

Create files in `ai/knowledge/`. Recommended names: `profile.json`, `experience.json`, `education.json`,
`skills.json`, `projects.json`, `publications.json`, `certifications.json` (the same list is in
`ai/config.json` → `knowledge_files`; any `*.json` in the folder is embedded).

Each file is a **list** of documents:

```json
[
  {
    "id": "project-temporal-kg-recsys",
    "category": "projects",
    "title": "Temporal knowledge-graph recommender",
    "text": "Problem: ... Approach/architecture: ... Technologies: PyTorch, ... Outcome: ... (only what is documented)",
    "keywords": ["recommender systems", "knowledge graphs", "PyTorch"],
    "url": "https://github.com/8-chems/<repo>"
  }
]
```

Rules that make the bot good:
1. **One topic per document**, roughly 80–300 words. One project = one document; one job = one document (or one per major responsibility).
2. **`id` must be unique** across all files (the script stops on duplicates).
3. **Write facts, not marketing.** Include dates, employer, role, tools, results *only if you can verify them* (CV, repos, papers). The bot is instructed never to invent anything, so anything missing is answered "not documented".
4. **Distinguish kinds of experience** in the text itself: professional job / academic research / personal project / currently learning. The bot repeats this distinction.
5. **Keywords**: add synonyms and acronyms visitors may type ("recsys", "LLM", "KG"). They help both semantic and keyword search.
6. **`url`**: repo, paper, or page. The bot links to it in answers.
7. **Nothing private**: no phone, home address, salary, or anything you don't already publish.
8. Languages: if some documents are French, use the multilingual model (step 6, option B).

### 5.2 From your CV PDFs
Extract the text of the PDF (any PDF-to-text tool), split it by section, and write documents following the
rules above. (A helper script to draft this automatically can be added later; always review the result by hand.)

---

## 6. Generate embeddings (on your computer)

```bash
python3 -m venv .venv && source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install sentence-transformers huggingface_hub
python scripts/generate_embeddings.py --backend local
```

Output: `ai/embeddings/vectors.json` (documents + unit-length vectors) and `keyword_index.json`.
The first run downloads the model to your machine (a few hundred MB of cache, not committed).

**Option A (default, English):** `sentence-transformers/all-MiniLM-L6-v2` → browser model `Xenova/all-MiniLM-L6-v2`.
**Option B (French + English):**
```bash
python scripts/generate_embeddings.py --backend local --model intfloat/multilingual-e5-small
```
Then use `Xenova/multilingual-e5-small` in step 7 (larger download, ~120 MB; update `retrieval.model_size_mb` in `ai/config.json`).

> The model used to create vectors **must be the same** as the one the browser loads. The script
> writes the browser model name into `vectors.json` (`browser_model`) so nothing can drift.

### 6.1 Put the browser model in the repo

```bash
python scripts/download_model.py                         # default model
# or: python scripts/download_model.py Xenova/multilingual-e5-small
```
This creates `assets/chatbot/models/Xenova/all-MiniLM-L6-v2/{config.json,tokenizer.json,tokenizer_config.json,onnx/model_quantized.onnx}` (≈23 MB). **Commit it** (GitHub accepts files up to 100 MB).
If you skip this, the chatbot still works with keyword search only.

Re-run step 6 whenever you edit a knowledge file.

---

## 7. Deploy the Cloudflare Worker (the key proxy)

### 7.1 Log in
```bash
cd worker
npm install
npx wrangler login          # opens the browser; authorize your Cloudflare account
```

### 7.2 Configure `worker/wrangler.toml`
- `ALLOWED_ORIGINS`: your site, exactly as the browser sends it: `https://8-chems.github.io` (no path, no trailing slash). Comma-separate several origins. For local testing temporarily add `http://localhost:8000`.
- `LLM_MODEL`: replace `REPLACE_WITH_YOUR_MODEL_ID` with the model id your LLM API expects.
- `MAX_TOKENS` (answer length cap) and `RATE_PER_MIN` (requests per visitor IP per minute per Worker instance).

### 7.3 Store the secrets (never in files, never in git)
```bash
npx wrangler secret put LLM_API_KEY      # paste your key when prompted
npx wrangler secret put LLM_BASE_URL     # e.g. https://your-llm-host.example/v1  (the part before /chat/completions)
```

### 7.4 Deploy
```bash
npx wrangler deploy
```
It prints a URL like `https://portfolio-chat.<your-subdomain>.workers.dev`.

*No-terminal alternative:* Cloudflare dashboard → Workers & Pages → Create → Worker → paste
`worker/src/index.js` → Settings → Variables (add the vars from `wrangler.toml`) and **Secrets**
(`LLM_API_KEY`, `LLM_BASE_URL`) → Deploy.

### 7.5 Test the Worker
```bash
curl -i -X POST https://portfolio-chat.<your-subdomain>.workers.dev/chat \
  -H "Origin: https://8-chems.github.io" -H "Content-Type: application/json" \
  -d '{"system":"You are a test.","messages":[{"role":"user","content":"Say ok"}]}'
```
- `200` with `{"content":"..."}` → works.
- `403` → your `Origin` isn't in `ALLOWED_ORIGINS`.
- `500 Server not configured` → a secret or `LLM_MODEL` is missing.
- `502` → the Worker can't reach the LLM API. **The LLM API must be reachable from the public internet**
  (not only from a private/VPN network). Check from a phone on mobile data or a public server.
  If it is not reachable, a Worker cannot work; see "Plan B" at the end.

### 7.6 Tell the chatbot where the Worker is
Edit `ai/config.json`:
```json
"proxy_url": "https://portfolio-chat.<your-subdomain>.workers.dev/chat"
```
(`default_provider` is already `"proxy"`.) The proxy URL is not a secret; the Worker's origin check, size
limits and rate limit protect it.

---

## 8. Protect the Worker from abuse

The visitor never sees your key, but anyone can *call* the Worker, so limit damage:

1. **Built in:** origin allow-list, request-size caps (40 000 chars), max 14 messages, answer length cap (`MAX_TOKENS`), 55 s timeout, per-IP limit (`RATE_PER_MIN`). The origin check stops other websites in browsers; it cannot stop someone calling the URL directly with `curl` and a fake `Origin` header, which is why the next items matter.
2. **Edge rate limiting (recommended):** in the Cloudflare dashboard open your domain/Worker's *Security → WAF → Rate limiting rules* (the free plan includes a basic rule, availability and limits can change, check the current dashboard) and rate-limit `POST /chat` per IP, e.g. 20 requests / 10 minutes.
3. **Watch usage:** Workers & Pages → your Worker → Metrics. The free plan has a daily request cap (check Cloudflare's current limits page); when reached, the bot simply falls back to showing passages.
4. **Quota on the LLM side:** if your LLM provider allows per-key limits, set one.
5. **Kill switch:** rotate the key (`wrangler secret put LLM_API_KEY`) or delete the Worker; the site keeps working in fallback mode.

---

## 9. Test locally, then publish

```bash
cd ..                      # repo root
python3 -m http.server 8000
```
Open `http://localhost:8000` (opening the file directly via `file://` will NOT work). For the Worker to accept
localhost, add `http://localhost:8000` to `ALLOWED_ORIGINS` and redeploy; remove it afterward.

Checklist (open DevTools → Console and Network):
1. Floating button bottom-right; click opens, click again minimizes, × closes and resets.
2. Welcome message + 6 suggested questions.
3. First question → notice "download a small search model (~23 MB)" → click Download → progress bar → answer.
   Click "Use basic search" instead → no download, keyword results.
4. Reload: no notice, model loads from cache.
5. Network tab: the request to the Worker contains **no key**; nothing in the repo contains one.
6. Recruiter button → paste a job description → structured comparison, with "not verified" items.
7. Try an off-topic or unanswerable question → the bot says the info isn't documented.
8. Resize to phone width → the panel goes full screen.

Publish:
```bash
git add assets ai scripts worker .gitignore .env.example README.md
git status          # CONFIRM no .env and no secrets are listed
git commit -m "Add AI chatbot"
git push
```
GitHub Pages redeploys in about a minute. If you changed files but see old behavior, hard-refresh (Ctrl/Cmd+Shift+R).

---

## 10. Everyday operations

| I want to… | Do this |
|---|---|
| Add/edit facts | edit `ai/knowledge/*.json` → `python scripts/generate_embeddings.py --backend local` → commit `ai/` |
| Change welcome text, suggestions, tone, limits | edit `ai/config.json` |
| Change the model/endpoint/key | `wrangler secret put ...` (and `LLM_MODEL` in `wrangler.toml` + `wrangler deploy`) |
| Change the answer length | `MAX_TOKENS` in `wrangler.toml` + `wrangler deploy` |
| Allow another website | add it to `ALLOWED_ORIGINS` + `wrangler deploy` |
| Switch the search model | `generate_embeddings.py --model ...` + `download_model.py <browser model>` + update `model_size_mb` |
| Disable written answers | leave `proxy_url` empty: the bot shows matching passages only |

Visitors can also pick **OpenAI** or **Anthropic** in ⚙ and use their own key (stored only in that tab's
`sessionStorage`, sent only to that provider, billed to them). Remove the entries under `providers` in
`ai/config.json` if you don't want that option.

### 10.1 Managing the Cloudflare Worker day to day

Dashboard menu names change from time to time; if one differs, look for the same word nearby.

**First time**
1. Create a free account at https://dash.cloudflare.com/sign-up and verify your email. The free Workers plan should not ask for a card; check the plan shown before confirming anything.
2. The first time you open *Workers & Pages* Cloudflare asks you to pick a `workers.dev` subdomain. It becomes part of your URL (`portfolio-chat.<subdomain>.workers.dev`).
3. `cd worker && npm install && npx wrangler login` links your terminal to the account (check with `npx wrangler whoami`).

**Where things are in the dashboard** (*Workers & Pages* → click `portfolio-chat`)
- **Metrics**: requests, errors, CPU time. Check it weekly at first.
- **Logs / Observability**: live requests and errors (you may need to enable logging). The Worker never logs message content or keys.
- **Settings → Variables and Secrets**: edit `ALLOWED_ORIGINS`, `LLM_MODEL`, etc. and replace secrets. Secrets are write-only: you can overwrite them but never read them back, so keep your key in a password manager.
- **Deployments / Versions**: every deploy is kept, so you can roll back.
- **Settings → Domains & Routes**: the `workers.dev` route can be disabled (kill switch).

**Commands (run inside `worker/`)**
```bash
npx wrangler deploy                    # publish code/config changes
npx wrangler tail                      # live log stream while you test the chatbot
npx wrangler deployments list          # deployment history
npx wrangler rollback                  # go back to the previous version
npx wrangler secret list               # names of secrets (values are never shown)
npx wrangler secret put LLM_API_KEY    # set or replace a secret
npx wrangler secret delete LLM_API_KEY # remove a secret
npx wrangler delete                    # delete the Worker entirely
```

**Rotate the key (e.g. after a leak or on a schedule)**
1. Create the new key at your LLM provider.
2. `npx wrangler secret put LLM_API_KEY` and paste it. The change applies immediately, no redeploy needed.
3. Revoke the old key at the provider.
4. Send one test message in the chatbot.

**Emergency stop**
- Fastest: replace the key with garbage (`wrangler secret put LLM_API_KEY`), or disable the `workers.dev` route in the dashboard. The site keeps working and shows matching passages instead of written answers.
- Permanent: `npx wrangler delete`, then set `"proxy_url": ""` in `ai/config.json` and push.

**Working on another computer**
Clone the repo, `cd worker && npm install && npx wrangler login`. The secrets stay stored in Cloudflare; you do not need them locally.

**Testing the Worker locally (optional)**
Create `worker/.dev.vars` with `LLM_API_KEY=...` and `LLM_BASE_URL=...`, run `npx wrangler dev`, and use `http://localhost:8787/chat` as `proxy_url` while testing. `.dev.vars` is gitignored; never commit it.

**Costs and limits**
The free plan has a daily request cap and per-request CPU limits (see Cloudflare's current limits page). Your real cost risk is on the LLM provider side, so set quotas there too (section 8). Exceeding the cap just makes the chatbot fall back to passages.

---

## 11. Security & privacy checklist

- [ ] No API key, endpoint or `.env` in the repo (`git log -p | grep -i key` if unsure). If a key was ever committed, **rotate it**; deleting the file does not erase git history.
- [ ] `.env`, `worker/.dev.vars`, `worker/node_modules/` and `worker/.wrangler/` are listed in `.gitignore`.
- [ ] `ALLOWED_ORIGINS` contains only your real site (no localhost in production).
- [ ] Knowledge files contain only information you already publish.
- [ ] Answers are rendered through the sanitizing Markdown renderer (HTML is escaped, only http/https links).
- [ ] Add a short note on your site that chat messages are sent to a language-model service to produce answers.

---

## 12. Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| No button appears | wrong script path, or JS error: check Console and that `assets/chatbot/chatbot.js` returns 200 |
| "The assistant couldn't load" | `ai/config.json` missing or invalid JSON (validate it) |
| Bot shows passages instead of written answers | `proxy_url` empty/wrong, or Worker unreachable: check Network tab and step 7.5 |
| "This site isn't allowed to use the assistant" (403) | `ALLOWED_ORIGINS` doesn't exactly match your site origin |
| "Too many requests" (429) | rate limit hit; wait a minute (or raise `RATE_PER_MIN`) |
| "temporarily unavailable" (502/500) | Worker can't reach the LLM API, wrong `LLM_MODEL`, or missing secret |
| Always keyword search | model files missing/wrong path (`assets/chatbot/models/<browser_model>/…`), or `vectors.json` missing; check Console |
| Model download stalls at 0 % | the ONNX runtime/library loads from jsDelivr first (network/ad-blocker?); check Console |
| Wrong/irrelevant retrieval | documents too long or vague; split them, add keywords, lower `min_score` slightly in `ai/config.json` |
| Works locally, not on GitHub | forgot to commit `ai/embeddings/vectors.json` or the model folder |
| `file://` errors | use `python3 -m http.server` |

---

## 13. Plan B if the LLM API isn't reachable from the internet

A Cloudflare Worker can only call public endpoints. In that case choose one:
1. Run the proxy on a machine inside the network (e.g. a small server/VM) and expose it; this is no longer "free static" but the chatbot code stays the same (only `proxy_url` changes).
2. Keep the bot in retrieval-only mode (empty `proxy_url`): it still answers with the most relevant documented passages.
3. Let visitors use their own OpenAI/Anthropic key from ⚙.

---

## 14. Limits to be aware of

- Free Cloudflare Workers and your LLM quota are finite; heavy traffic → fallback mode.
- The first question on a fresh browser triggers the ~23 MB model download (with consent and progress). Repeat visits are instant.
- Small embedding models are good, not perfect: well-structured documents matter more than anything else.
- Answers come from the retrieved passages only. If a fact isn't in your knowledge base, the bot says so by design.
