# Requires UMLS installation — see quickumls docs
# Fallback: the entityExtractor.js regex path handles sidecar-down gracefully
from flask import Flask, request, jsonify

app = Flask(__name__)

@app.route('/health')
def health(): return jsonify({"ok": True})

@app.route('/extract', methods=['POST'])
def extract():
    # Minimal stub — replace with real QuickUMLS when UMLS license obtained
    return jsonify({"entities": []})

app.run(port=5001)