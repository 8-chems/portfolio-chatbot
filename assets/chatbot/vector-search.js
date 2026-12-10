// Retrieval: semantic (query embedded in-browser with Transformers.js, cosine
// similarity vs. the precomputed vectors) with a BM25 keyword fallback.
// The browser model MUST be the same model that generated vectors.json.
const TRANSFORMERS_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.2";
const TOKEN = /[a-z0-9àâçéèêëîïôûùüÿœ+#.]{2,}/g;
const tokenize = (s) => s.toLowerCase().match(TOKEN) || [];
const docText = (d) => `${d.title}\n${(d.keywords || []).join(", ")}\n${d.text}`;

const INTENT_RULES = [
  ["projects", /\b(projects?|repos?|repositories|github|kaggle|notebooks?|built|portfolio)\b/i],
  ["experience", /\b(experiences?|work(?:ed|ing)?|career|jobs?|roles?|compan(?:y|ies)|employers?|internships?|background|cv|resume)\b/i],
  ["research", /\b(academic|research(?:er)?|publications?|papers?|phd|doctorate|thesis|lab(?:oratory)?|estin|litan|labged|lipade|university|journals?|conferences?)\b/i],
  ["skills", /\b(skills?|stack|tech(?:nolog(?:y|ies))?|frameworks?|libraries|languages?|tools?)\b/i],
  ["blogger", /\b(blog(?:ger)?|articles?|posts?|writ(?:e|es|ing|ten)|tutorials?|guides?)\b/i],
  ["news", /\b(news|announcements?|updates?|awards?|events?)\b/i],
  ["profile", /\b(who is|about (?:him|chemseddine)|biograph(?:y|ies)|bio|contact|email|location|city|education|degrees?)\b/i],
  ["cv", /\b(cv|resume|education|degrees?|phd|doctorate|university|experiences?|career|skills?|competencies|projects?|lipade|litan|nechma|ux lab|labged|who is|about (?:him|chemseddine)|background)\b/i],
];

export function detectIntentCategories(query) {
  const cats = new Set();
  for (const [cat, re] of INTENT_RULES) {
    if (re.test(query)) cats.add(cat);
  }
  if (cats.has("profile")) cats.add("experience");
  return cats.size ? cats : null;
}

export class Retriever {
  constructor(kb) {
    this.docs = kb.docs;
    this.vectors = kb.vectors;
    this.extractor = null;
    this.mode = "keyword";
    this._buildBM25();
  }

  /** Download the embedding model (once, then cached by the browser). */
  async init(onStatus, modelBase, onProgress) {
    const model = this.vectors && this.vectors.browser_model;
    if (!model) return;
    try {
      onStatus && onStatus("Loading search model (first time only)…");
      const { pipeline, env } = await import(TRANSFORMERS_URL);
      // Model files are served from this repo (assets/chatbot/models/<model id>/…), not Hugging Face.
      env.allowLocalModels = true;
      env.allowRemoteModels = false;
      env.localModelPath = modelBase;
      this.extractor = await pipeline("feature-extraction", model, { dtype: "q8", progress_callback: onProgress });
      this.mode = "semantic";
    } catch (e) {
      console.warn("[chatbot] embedding model unavailable, falling back to keyword search:", e);
    }
  }

  async search(query, k = 5, minScore = 0.25, categories = undefined) {
    const targetCats = categories === undefined ? detectIntentCategories(query) : categories;
    const runSearch = async (allowed) => {
      if (this.mode === "semantic") {
        const prefix = this.vectors.query_prefix || "";
        const out = await this.extractor(prefix + query, { pooling: "mean", normalize: true });
        const q = out.data;
        const pool = allowed
          ? this.vectors.items.filter((d) => allowed.has(d.category))
          : this.vectors.items;
        const scored = pool.map((d) => {
          const v = d.vector;
          let dot = 0;
          for (let i = 0; i < v.length; i++) dot += v[i] * q[i]; // both unit vectors → cosine
          return { ...d, score: dot };
        });
        return scored.filter((d) => d.score >= minScore).sort((a, b) => b.score - a.score).slice(0, k);
      }
      return this._bm25(query, k, allowed);
    };

    const hits = await runSearch(targetCats);
    if (targetCats && hits.length === 0) return runSearch(null);
    return hits;
  }

  _buildBM25() {
    this.tf = this.docs.map((d) => {
      const m = new Map();
      for (const t of tokenize(docText(d))) m.set(t, (m.get(t) || 0) + 1);
      return m;
    });
    this.len = this.tf.map((m) => [...m.values()].reduce((a, b) => a + b, 0));
    this.avg = this.len.reduce((a, b) => a + b, 0) / (this.len.length || 1);
    this.df = new Map();
    for (const m of this.tf) for (const t of m.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
  }

  _bm25(query, k, allowed = null) {
    const N = this.docs.length, k1 = 1.5, b = 0.75;
    const terms = [...new Set(tokenize(query))];
    const scored = [];
    for (let i = 0; i < this.docs.length; i++) {
      const d = this.docs[i];
      if (allowed && !allowed.has(d.category)) continue;
      let s = 0;
      for (const t of terms) {
        const f = this.tf[i].get(t);
        if (!f) continue;
        const n = this.df.get(t);
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * this.len[i] / this.avg));
      }
      if (s > 0) scored.push({ ...d, score: s });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, k);
  }
}
