from flask import Flask, request, jsonify
from sentence_transformers import CrossEncoder

app = Flask(__name__)
model = CrossEncoder('cross-encoder/ms-marco-MiniLM-L-6-v2', max_length=512)

@app.route('/health')
def health(): return jsonify({"ok": True})

@app.route('/rerank', methods=['POST'])
def rerank():
    pairs = [(p['query'], p['document']) for p in request.json['pairs']]
    scores = model.predict(pairs, show_progress_bar=False).tolist()
    return jsonify({"scores": scores})

app.run(port=5002)