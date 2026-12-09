"""Generate static embeddings for the portfolio chatbot knowledge base.

Reads every ai/knowledge/*.json (a list of documents, or {"documents": [...]}),
each with: id, category, title, text, keywords, url.
Writes ai/embeddings/vectors.json (and ai/embeddings/keyword_index.json always,
as the fallback retrieval index).

Backends
--------
local    sentence-transformers on this machine. The SAME model runs in the
         browser through Transformers.js, so visitors need no API key.
         pip install sentence-transformers
gateway  OpenAI-compatible /embeddings endpoint, configured via
         CUSTOM_LLM_BASE_URL / CUSTOM_LLM_API_KEY / CUSTOM_EMBED_MODEL in .env.
         Browser cannot query this one without exposing the key.
none     Only build the keyword index.

Examples
--------
    python scripts/generate_embeddings.py --backend local
    python scripts/generate_embeddings.py --backend local --model intfloat/multilingual-e5-small
    python scripts/generate_embeddings.py --backend gateway
    python scripts/generate_embeddings.py --backend none
"""
import argparse
import json
import math
import os
import re
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
KNOWLEDGE_DIR = ROOT / "ai" / "knowledge"
OUT_DIR = ROOT / "ai" / "embeddings"

# sentence-transformers model -> Transformers.js (browser) model id
BROWSER_MODEL = {
    "sentence-transformers/all-MiniLM-L6-v2": "Xenova/all-MiniLM-L6-v2",
    "BAAI/bge-small-en-v1.5": "Xenova/bge-small-en-v1.5",
    "intfloat/multilingual-e5-small": "Xenova/multilingual-e5-small",
}


def load_documents():
    docs = []
    for path in sorted(KNOWLEDGE_DIR.glob("*.json")):
        data = json.loads(path.read_text(encoding="utf-8"))
        items = data["documents"] if isinstance(data, dict) else data
        for d in items:
            d.setdefault("category", path.stem)
            d.setdefault("keywords", [])
            d.setdefault("url", "")
            for k in ("id", "title", "text"):
                if not d.get(k):
                    sys.exit(f"{path.name}: document missing '{k}': {d}")
            docs.append(d)
    ids = [d["id"] for d in docs]
    dupes = {i for i in ids if ids.count(i) > 1}
    if dupes:
        sys.exit(f"Duplicate document ids: {sorted(dupes)}")
    if not docs:
        sys.exit(f"No documents found in {KNOWLEDGE_DIR}")
    return docs


def doc_text(d):
    """Text that gets embedded: title + keywords + body."""
    kw = ", ".join(d["keywords"])
    return f'{d["title"]}\n{kw}\n{d["text"]}'.strip()


def normalize(v):
    n = math.sqrt(sum(x * x for x in v)) or 1.0
    return [round(x / n, 5) for x in v]  # unit vectors -> browser can use dot product


def embed_local(texts, model_name):
    try:
        from sentence_transformers import SentenceTransformer
    except ImportError:
        sys.exit("pip install sentence-transformers")
    if "e5" in model_name:  # e5 models require a prefix on documents
        texts = [f"passage: {t}" for t in texts]
    model = SentenceTransformer(model_name)
    vecs = model.encode(texts, normalize_embeddings=True, show_progress_bar=True)
    return [[round(float(x), 5) for x in v] for v in vecs]


def embed_gateway(texts, model_name):
    import requests
    from dotenv import load_dotenv

    load_dotenv(ROOT / ".env", override=False)
    base = (os.getenv("CUSTOM_LLM_BASE_URL") or "").rstrip("/")
    key = os.getenv("CUSTOM_LLM_API_KEY")
    model = model_name or os.getenv("CUSTOM_EMBED_MODEL")
    if not base or not key or not model:
        sys.exit("Set CUSTOM_LLM_BASE_URL, CUSTOM_LLM_API_KEY and CUSTOM_EMBED_MODEL in .env.")
    out = []
    for i in range(0, len(texts), 16):
        r = requests.post(f"{base}/embeddings",
                          headers={"Authorization": f"Bearer {key}"},
                          json={"model": model, "input": texts[i:i + 16]}, timeout=120)
        r.raise_for_status()
        data = sorted(r.json()["data"], key=lambda x: x["index"])
        out += [normalize(x["embedding"]) for x in data]
        print(f"  embedded {len(out)}/{len(texts)}")
    return out


def tokenize(s):
    return re.findall(r"[a-z0-9àâçéèêëîïôûùüÿœ+#.]{2,}", s.lower())


def build_keyword_index(docs):
    """BM25-ready index: per-doc term frequencies + document frequencies."""
    tfs = [Counter(tokenize(doc_text(d))) for d in docs]
    df = Counter(t for tf in tfs for t in tf)
    return {
        "n_docs": len(docs),
        "avg_len": sum(sum(tf.values()) for tf in tfs) / len(docs),
        "df": df,
        "docs": [{"id": d["id"], "len": sum(tf.values()), "tf": tf} for d, tf in zip(docs, tfs)],
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--backend", choices=["local", "gateway", "none"], default="local")
    ap.add_argument("--model", default="sentence-transformers/all-MiniLM-L6-v2")
    args = ap.parse_args()

    docs = load_documents()
    print(f"{len(docs)} documents from {KNOWLEDGE_DIR}")
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    (OUT_DIR / "keyword_index.json").write_text(
        json.dumps(build_keyword_index(docs), ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8")
    print("wrote keyword_index.json (fallback retrieval)")

    # Document metadata shipped to the browser (no vectors) lives alongside the vectors.
    if args.backend == "none":
        return

    texts = [doc_text(d) for d in docs]
    if args.backend == "local":
        vectors = embed_local(texts, args.model)
        browser_model = BROWSER_MODEL.get(args.model)
        if not browser_model:
            print(f"warning: no known Transformers.js build for {args.model}; "
                  "browser query embedding will need a compatible ONNX export.")
        query_prefix = "query: " if "e5" in args.model else ""
    else:
        vectors = embed_gateway(texts, None if args.model.startswith("sentence") else args.model)
        browser_model, query_prefix = None, ""

    payload = {
        "backend": args.backend,
        "model": args.model,
        "browser_model": browser_model,   # what chatbot JS must load for queries
        "query_prefix": query_prefix,
        "dim": len(vectors[0]),
        "normalized": True,
        "items": [
            {"id": d["id"], "category": d["category"], "title": d["title"],
             "text": d["text"], "keywords": d["keywords"], "url": d["url"], "vector": v}
            for d, v in zip(docs, vectors)
        ],
    }
    out = OUT_DIR / "vectors.json"
    out.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {out} ({out.stat().st_size / 1024:.0f} KB, dim={payload['dim']})")


if __name__ == "__main__":
    main()
