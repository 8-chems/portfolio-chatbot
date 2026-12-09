// Retrieval: semantic (query embedded in-browser with Transformers.js, cosine
// similarity vs. the precomputed vectors) with a BM25 keyword fallback.
// The browser model MUST be the same model that generated vectors.json.
const TRANSFORMERS_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.2";
const TOKEN = /[a-z0-9àâçéèêëîïôûùüÿœ+#.]{2,}/g;
const tokenize = (s) => s.toLowerCase().match(TOKEN) || [];
const docText = (d) => `${d.title}\n${(d.keywords || []).join(", ")}\n${d.text}`;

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

  async search(query, k = 5, minScore = 0.25) {
    if (this.mode === "semantic") {
      const prefix = this.vectors.query_prefix || "";
      const out = await this.extractor(prefix + query, { pooling: "mean", normalize: true });
      const q = out.data;
      const scored = this.vectors.items.map((d) => {
        const v = d.vector;
        let dot = 0;
        for (let i = 0; i < v.length; i++) dot += v[i] * q[i]; // both unit vectors → cosine
        return { ...d, score: dot };
      });
      return scored.filter((d) => d.score >= minScore).sort((a, b) => b.score - a.score).slice(0, k);
    }
    return this._bm25(query, k);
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

  _bm25(query, k) {
    const N = this.docs.length, k1 = 1.5, b = 0.75;
    const terms = [...new Set(tokenize(query))];
    const scored = this.docs.map((d, i) => {
      let s = 0;
      for (const t of terms) {
        const f = this.tf[i].get(t);
        if (!f) continue;
        const n = this.df.get(t);
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * this.len[i] / this.avg));
      }
      return { ...d, score: s };
    });
    return scored.filter((d) => d.score > 0).sort((a, b) => b.score - a.score).slice(0, k);
  }
}
