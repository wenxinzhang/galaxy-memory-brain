#!/usr/bin/env python3
"""embed_server.py — 本机 OpenAI 兼容 embeddings 服务（fastembed / bge-small-zh-v1.5）
端口 8781，供星河大脑（DSH 插件与 galaxy 提炼/检索）使用。
用法: .venv-embed/bin/python embed_server.py [port]
"""
import errno
import json
import sys
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from fastembed import TextEmbedding

MODEL = "BAAI/bge-small-zh-v1.5"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8781
_lock = threading.Lock()
_model = None


def model():
    global _model
    with _lock:
        if _model is None:
            _model = TextEmbedding(model_name=MODEL)
        return _model


class H(BaseHTTPRequestHandler):
    def _send(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path in ("/health", "/"):
            self._send({"ok": True, "model": MODEL})
        elif self.path == "/v1/models":
            self._send({"object": "list", "data": [{"id": MODEL, "object": "model"}]})
        else:
            self._send({"error": "not found"}, 404)

    def do_POST(self):
        if self.path != "/v1/embeddings":
            return self._send({"error": "not found"}, 404)
        try:
            n = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(n) or b"{}")
            texts = req.get("input") or []
            if isinstance(texts, str):
                texts = [texts]
            texts = [str(t) for t in texts]
            vecs = list(model().embed(texts))
            self._send({
                "object": "list",
                "model": MODEL,
                "data": [{"object": "embedding", "index": i, "embedding": v.tolist()} for i, v in enumerate(vecs)],
                "usage": {"prompt_tokens": sum(len(t) for t in texts), "total_tokens": sum(len(t) for t in texts)},
            })
        except Exception as e:
            self._send({"error": {"message": str(e)}}, 500)

    def log_message(self, *a):
        pass


def already_healthy(timeout=2.0):
    """端口上已经有实例，而且它答得出 /health —— 说明服务在，只是不是我。"""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=timeout) as r:
            return json.loads(r.read() or b"{}").get("ok") is True
    except Exception:
        return False


if __name__ == "__main__":
    print(f"embed server :{PORT} model={MODEL}", flush=True)
    try:
        srv = ThreadingHTTPServer(("127.0.0.1", PORT), H)
    except OSError as exc:
        # LaunchAgent 与手工启动可能撞在一起。已有健康实例在跑就不是故障：
        # 正常退出，别让 launchd 把状态标成 last exit code = 1 让人误以为向量挂了。
        if exc.errno != errno.EADDRINUSE or not already_healthy():
            raise
        print(f"embed server :{PORT} 已有健康实例在跑，本实例退出（不是故障）", flush=True)
        sys.exit(0)
    srv.serve_forever()
