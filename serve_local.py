"""Локальный сервер для ПК (127.0.0.1:8080): отдаёт интерфейс из site/ и читает/пишет F:\\life-tracker-vault\\data."""

from __future__ import annotations

import json
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SITE_DIR = Path(__file__).resolve().parent / "site"
VAULT_DATA = Path(r"F:\life-tracker-vault\data")


class LocalVaultHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(SITE_DIR), **kwargs)

    def do_GET(self):
        clean_path = self.path.split("?", 1)[0]
        if clean_path.startswith("/local-vault/data/"):
            fname = Path(clean_path).name
            fpath = VAULT_DATA / fname
            if fpath.exists() and fpath.suffix == ".json":
                raw = fpath.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return
            self.send_error(404, "Vault file not found")
            return
        return super().do_GET()

    def do_POST(self):
        clean_path = self.path.split("?", 1)[0]
        if clean_path == "/local-vault/save-state":
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length).decode("utf-8")
            parsed = json.loads(body)
            VAULT_DATA.mkdir(parents=True, exist_ok=True)
            (VAULT_DATA / "state.json").write_text(
                json.dumps(parsed, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            resp = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(resp)))
            self.end_headers()
            self.wfile.write(resp)
            return
        self.send_error(404, "Unknown endpoint")


if __name__ == "__main__":
    # Слушаем СТРОГО 127.0.0.1 (недоступно даже из локальной Wi-Fi сети)
    srv = ThreadingHTTPServer(("127.0.0.1", 8080), LocalVaultHandler)
    print("Local Tracker running on http://127.0.0.1:8080")
    srv.serve_forever()
