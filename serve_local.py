"""Локальный сервер для ПК (127.0.0.1:8080): отдаёт интерфейс из site/, читает/пишет F:\\life-tracker-vault\\data и даёт лёгкий ИИ-чат через agy."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
SITE_DIR = ROOT_DIR / "site"
VAULT_DATA = Path(r"F:\life-tracker-vault\data")
AGY_WORKDIR = ROOT_DIR / ".agy_workdir"
LIGHT_AGY_MODEL = os.getenv("AGY_CHAT_MODEL", "gemini-4-hydrogen-low")

ALLOWED_ORIGINS = {
    "http://127.0.0.1:8080",
    "http://localhost:8080",
    "https://rimelaa.github.io",
}


def find_agy_binary() -> str | None:
    env_path = os.getenv("AGY_PATH")
    if env_path and os.path.exists(env_path):
        return env_path
    found = shutil.which("agy")
    if found:
        return found
    for path in (
        os.path.expandvars(r"%LOCALAPPDATA%\agy\bin\agy.exe"),
        os.path.expanduser("~/.local/bin/agy"),
    ):
        if os.path.exists(path):
            return path
    return None


def call_agy_light(prompt: str, timeout: int = 90) -> str:
    agy_bin = find_agy_binary()
    if not agy_bin:
        raise RuntimeError("Antigravity CLI (agy) не найден на ПК")
    AGY_WORKDIR.mkdir(parents=True, exist_ok=True)
    cmd = [
        agy_bin,
        "-p",
        prompt[:22000],
        "--model",
        LIGHT_AGY_MODEL,
        "--output-format",
        "text",
        "--disable-slash-commands",
        "--sandbox",
        "--print-timeout",
        f"{timeout}s",
    ]
    res = subprocess.run(
        cmd,
        cwd=str(AGY_WORKDIR),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout + 15,
    )
    if res.returncode != 0:
        raise RuntimeError(f"agy error ({res.returncode}): {res.stderr[:260]}")
    return res.stdout.strip()


class LocalVaultHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(SITE_DIR), **kwargs)

    def _send_cors_headers(self):
        origin = self.headers.get("Origin", "")
        if origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _send_json(self, status: int, payload: dict):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_OPTIONS(self):
        self.send_response(204)
        self._send_cors_headers()
        self.end_headers()

    def do_GET(self):
        clean_path = self.path.split("?", 1)[0]
        if clean_path == "/local-vault/ping":
            self._send_json(
                200,
                {
                    "ok": True,
                    "agyAvailable": bool(find_agy_binary()),
                    "model": LIGHT_AGY_MODEL,
                },
            )
            return
        if clean_path.startswith("/local-vault/data/"):
            fname = Path(clean_path).name
            fpath = VAULT_DATA / fname
            if fpath.exists() and fpath.suffix == ".json":
                raw = fpath.read_bytes()
                self.send_response(200)
                self._send_cors_headers()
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
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"

        if clean_path == "/local-vault/save-state":
            parsed = json.loads(body)
            VAULT_DATA.mkdir(parents=True, exist_ok=True)
            (VAULT_DATA / "state.json").write_text(
                json.dumps(parsed, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            self._send_json(200, {"ok": True})
            return

        if clean_path == "/local-vault/ai-chat":
            try:
                parsed = json.loads(body)
                prompt = str(parsed.get("prompt", "")).strip()
                if not prompt:
                    self._send_json(400, {"ok": False, "error": "Пустой запрос"})
                    return
                raw_reply = call_agy_light(prompt)
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "provider": f"agy ({LIGHT_AGY_MODEL})",
                        "raw": raw_reply,
                    },
                )
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if clean_path == "/local-vault/run-nightly-replan":
            try:
                res = subprocess.run(
                    [sys.executable, r"F:\life-tracker-vault\scripts\nightly_replan.py", "--force"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=210,
                )
                if res.returncode != 0:
                    raise RuntimeError((res.stderr or res.stdout)[:300])
                self._send_json(200, {"ok": True, "output": res.stdout.strip()[-400:]})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if clean_path == "/local-vault/run-ai-review":
            try:
                res = subprocess.run(
                    [sys.executable, r"F:\life-tracker-vault\scripts\ai_review.py"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=180,
                )
                if res.returncode != 0:
                    raise RuntimeError((res.stderr or res.stdout)[:300])
                self._send_json(200, {"ok": True, "output": res.stdout.strip()[-400:]})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        self.send_error(404, "Unknown endpoint")


if __name__ == "__main__":
    # Слушаем СТРОГО 127.0.0.1 (недоступно даже из локальной Wi-Fi сети)
    srv = ThreadingHTTPServer(("127.0.0.1", 8080), LocalVaultHandler)
    print(f"Local Tracker running on http://127.0.0.1:8080 (AI chat model: {LIGHT_AGY_MODEL})")
    srv.serve_forever()
