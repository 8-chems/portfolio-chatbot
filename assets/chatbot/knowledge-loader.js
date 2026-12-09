// Loads the static knowledge base. Browser HTTP caching handles repeat visits.
// Preferred source: ai/embeddings/vectors.json (documents + vectors in one file).
// Fallback: the raw ai/knowledge/*.json files + keyword_index.json (keyword search only).
const AI_BASE_URL = "__AI_BASE_URL__";

const getJSON = async (url, cache = "default") => {
  const r = await fetch(url, { cache });
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.json();
};

function aiUrl(root, relPath) {
  const configured = AI_BASE_URL && !AI_BASE_URL.startsWith("__") ? AI_BASE_URL : "";
  if (configured) {
    const base = configured.endsWith("/") ? configured : configured + "/";
    return base + relPath;
  }
  const siteRoot = root.endsWith("/") ? root : root + "/";
  return siteRoot + (siteRoot.endsWith("/ai/") ? "" : "ai/") + relPath;
}

export async function loadConfig(root) {
  return getJSON(aiUrl(root, "config.json"), "no-cache");
}

export async function loadKnowledge(root, cfg) {
  try {
    const vectors = await getJSON(aiUrl(root, "embeddings/vectors.json"));
    return { docs: vectors.items, vectors };
  } catch (e) {
    console.warn("[chatbot] vectors.json unavailable, using keyword search:", e.message);
  }
  const docs = [];
  for (const name of cfg.knowledge_files) {
    try {
      const data = await getJSON(aiUrl(root, `knowledge/${name}.json`));
      for (const d of Array.isArray(data) ? data : data.documents || []) {
        docs.push({ category: name, keywords: [], url: "", ...d });
      }
    } catch (e) { console.warn("[chatbot] skipped", name, e.message); }
  }
  return { docs, vectors: null };
}
