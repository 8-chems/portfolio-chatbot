"""Download the browser embedding model into the repo so GitHub Pages serves it.

    pip install huggingface_hub
    python scripts/download_model.py                       # default MiniLM
    python scripts/download_model.py Xenova/multilingual-e5-small

Must match the "browser_model" written to ai/embeddings/vectors.json by
generate_embeddings.py. Files land in assets/chatbot/models/<model id>/.
"""
import sys
from pathlib import Path
from huggingface_hub import snapshot_download

model = sys.argv[1] if len(sys.argv) > 1 else "Xenova/all-MiniLM-L6-v2"
dest = Path(__file__).resolve().parent.parent / "assets" / "chatbot" / "models" / model
snapshot_download(
    repo_id=model, local_dir=dest,
    allow_patterns=["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx"],
)
size = sum(f.stat().st_size for f in dest.rglob("*") if f.is_file()) / 1e6
print(f"saved to {dest} ({size:.1f} MB)")
