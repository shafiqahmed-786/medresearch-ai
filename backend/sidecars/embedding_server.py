from flask import Flask, request, jsonify
from sentence_transformers import SentenceTransformer

app = Flask(__name__)
model = SentenceTransformer('sentence-transformers/all-MiniLM-L6-v2')

@app.route('/health')
def health(): return jsonify({"ok": True})

@app.route('/embed', methods=['POST'])
def embed():
    texts = request.json.get('texts', [])
    vecs = model.encode(texts, normalize_embeddings=True).tolist()
    return jsonify({"embeddings": vecs})

@app.route('/embed-single', methods=['POST'])
def embed_single():
    text = request.json.get('text', '')
    vec = model.encode([text], normalize_embeddings=True).tolist()[0]
    return jsonify({"embedding": vec})

app.run(port=5003)