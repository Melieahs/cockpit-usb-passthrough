#!/usr/bin/env python3
"""Serve the Cockpit plugin in a mock Cockpit harness for headless browser tests.

- Serves the real frontend files (index.html / index.js / index.css).
- Replaces ../base1/cockpit.js with a mock implementing cockpit.spawn via fetch.
- /__spawn runs the real backend helper with mock virsh / lsusb / systemctl.
- Applies a Cockpit-like Content-Security-Policy header.
"""
from __future__ import annotations

import http.server
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

UI_DIR = Path(__file__).resolve().parent
ROOT = UI_DIR.parents[1]
sys.path.insert(0, str(ROOT / "tests"))
import test_helper as th  # noqa: E402

CSP = (
    "default-src 'self'; connect-src 'self'; font-src 'self' data:; "
    "img-src 'self' data:; style-src 'self'; script-src 'self'; "
    "base-uri 'self'; form-action 'self'; object-src 'none'; "
    "block-all-mixed-content"
)

MOCK_COCKPIT_JS = r"""(function () {
  "use strict";
  window.__spawnCalls = [];
  window.cockpit = {
    spawn: function (args, options) {
      const argv = Array.isArray(args) ? args.slice() : [args];
      const opts = options || {};
      window.__spawnCalls.push({ argv: argv, options: opts });
      return fetch("/__spawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ argv: argv, options: opts }),
      }).then(function (resp) {
        return resp.json();
      }).then(function (data) {
        if (data.ok) return data.stdout;
        return Promise.reject({ message: data.error || "spawn failed", problem: "failed" });
      }, function (err) {
        return Promise.reject({ message: String(err), problem: "disconnected" });
      });
    },
  };
})();
"""

PARENT_HTML = """<!doctype html>
<html class="pf-v6-theme-dark">
<head><meta charset="utf-8"><title>mock cockpit shell</title></head>
<body>
<iframe id="frame" src="/usb-passthrough/index.html" width="1100" height="760"></iframe>
</body>
</html>
"""

MANIFESTS_TEMPLATE = """(function (root, data) {
  if (typeof define === 'function' && define.amd) { define(data); }
  if (typeof cockpit === 'object') { cockpit.manifests = data; }
  else { root.manifests = data; }
}(this, %s));
"""


class Harness:
    def __init__(self):
        self.work = Path(tempfile.mkdtemp(prefix="usbpt-ui-"))
        self.state = self.work / "state"
        self.bin_dir = self.work / "bin"
        self.www = self.work / "www"
        self.config = self.work / "config" / "config.json"
        (self.state / "inactive").mkdir(parents=True)
        (self.state / "live").mkdir()
        self.bin_dir.mkdir()
        (self.www / "base1").mkdir(parents=True)
        (self.www / "usb-passthrough").mkdir(parents=True)
        self.config.parent.mkdir(parents=True)

        # mock commands
        scripts = {
            "virsh": th.MOCK_VIRSH.format(python=sys.executable),
            "lsusb": th.MOCK_LSUSB.format(python=sys.executable),
            "systemctl": th.MOCK_SYSTEMCTL.format(python=sys.executable),
        }
        for name, content in scripts.items():
            path = self.bin_dir / name
            path.write_text(content, encoding="utf-8")
            path.chmod(path.stat().st_mode | stat.S_IXUSR)

        # fixtures
        (self.state / "inactive" / "win11.xml").write_text(th.INACTIVE_WIN11, encoding="utf-8")
        (self.state / "inactive" / "macos.xml").write_text(th.INACTIVE_MACOS, encoding="utf-8")
        (self.state / "live" / "win11.xml").write_text(th.LIVE_WIN11, encoding="utf-8")
        (self.state / "live" / "macos.xml").write_text(th.INACTIVE_MACOS, encoding="utf-8")
        (self.state / "running").write_text("win11\n", encoding="utf-8")
        (self.state / "lsusb.txt").write_text(th.LSUSB_TXT, encoding="utf-8")
        # 模拟已安装且运行的自动直通服务
        (self.state / "unit_available").write_text("1\n", encoding="utf-8")
        (self.state / "unit_active").write_text("1\n", encoding="utf-8")

        # frontend files
        for name in ("index.html", "index.js", "index.css"):
            shutil.copy2(ROOT / name, self.www / "usb-passthrough" / name)
        (self.www / "base1" / "cockpit.js").write_text(MOCK_COCKPIT_JS, encoding="utf-8")
        manifests = {
            "usb-passthrough": {
                "config": {
                    "helper": str(ROOT / "cockpit-usb-passthrough"),
                    "configPath": str(self.config),
                },
            }
        }
        (self.www / "manifests.js").write_text(
            MANIFESTS_TEMPLATE % json.dumps(manifests, ensure_ascii=False), encoding="utf-8"
        )

    def run_helper(self, argv):
        env = dict(os.environ)
        env.update({
            "PATH": str(self.bin_dir),
            "MOCK_DIR": str(self.state),
            "USB_PASSTHROUGH_CONFIG": str(self.config),
        })
        env.pop("USB_PASSTHROUGH_INTERVAL", None)
        proc = subprocess.run(
            [sys.executable, argv[0], *argv[1:]],
            capture_output=True, text=True, env=env, timeout=30,
        )
        with open(self.state / "spawn_calls.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps(argv, ensure_ascii=False) + "\n")
        return {"ok": proc.returncode == 0, "stdout": proc.stdout, "error": proc.stderr}


def make_handler(harness: Harness):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _send(self, code, body, content_type="application/octet-stream", extra=None):
            if isinstance(body, str):
                body = body.encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Security-Policy", CSP)
            for key, value in (extra or {}).items():
                self.send_header(key, value)
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_GET(self):
            path = self.path.split("?", 1)[0]
            mapping = {
                "/base1/cockpit.js": ("application/javascript; charset=utf-8", harness.www / "base1" / "cockpit.js"),
                "/manifests.js": ("application/javascript; charset=utf-8", harness.www / "manifests.js"),
                "/usb-passthrough/index.html": ("text/html; charset=utf-8", harness.www / "usb-passthrough" / "index.html"),
                "/usb-passthrough/index.js": ("application/javascript; charset=utf-8", harness.www / "usb-passthrough" / "index.js"),
                "/usb-passthrough/index.css": ("text/css; charset=utf-8", harness.www / "usb-passthrough" / "index.css"),
            }
            if path == "/parent.html":
                return self._send(200, PARENT_HTML, "text/html; charset=utf-8")
            if path not in mapping:
                return self._send(404, "not found", "text/plain; charset=utf-8")
            ctype, file_path = mapping[path]
            if not file_path.exists():
                return self._send(404, "not found", "text/plain; charset=utf-8")
            self._send(200, file_path.read_bytes(), ctype)

        def do_POST(self):
            if self.path != "/__spawn":
                return self._send(404, "not found", "text/plain; charset=utf-8")
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            argv = payload.get("argv") or []
            result = harness.run_helper(argv)
            result["options"] = payload.get("options")
            self._send(200, json.dumps(result, ensure_ascii=False), "application/json; charset=utf-8")

    return Handler


def main():
    harness = Harness()
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler(harness))
    port = server.server_address[1]
    info = {
        "port": port,
        "work": str(harness.work),
        "state": str(harness.state),
        "config": str(harness.config),
        "url": f"http://127.0.0.1:{port}/usb-passthrough/index.html",
    }
    print(json.dumps(info), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        shutil.rmtree(harness.work, ignore_errors=True)


if __name__ == "__main__":
    main()
