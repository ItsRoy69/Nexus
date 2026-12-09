"""NEXUS demo payments service (C14). Python standard library only.

Reads PORT (default 8080), HOST (default 127.0.0.1), NODE_NAME and REGION. The version comes from
release.json, which nexus-pack writes into each release.
"""

import json
import os
import signal
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

RELEASE = json.loads((Path(__file__).resolve().parent / "release.json").read_text(encoding="utf-8"))
STARTED = time.monotonic()


class Handler(BaseHTTPRequestHandler):
    server_version = "payments"
    sys_version = ""

    def _send(self, status, body):
        data = (json.dumps(body) + "\n").encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/healthz":
            self._send(200, {"status": "ok", "service": "payments", "version": RELEASE["version"]})
        elif path == "/":
            self._send(
                200,
                {
                    "service": "payments",
                    "version": RELEASE["version"],
                    "node": os.environ.get("NODE_NAME"),
                    "region": os.environ.get("REGION"),
                    "uptimeSec": int(time.monotonic() - STARTED),
                },
            )
        elif path == "/api/authorise":
            self._send(200, {"authorised": True, "version": RELEASE["version"]})
        else:
            self._send(404, {"error": "not found"})

    do_HEAD = do_GET

    def log_message(self, format, *args):  # noqa: A002 - BaseHTTPRequestHandler's signature
        sys.stdout.write("%s %s\n" % (self.address_string(), format % args))
        sys.stdout.flush()


def main():
    port = int(os.environ.get("PORT", "8080"))
    host = os.environ.get("HOST", "127.0.0.1")
    httpd = ThreadingHTTPServer((host, port), Handler)

    def stop(_signum, _frame):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    print(
        "payments %s listening on %s:%d (node %s, region %s)"
        % (RELEASE["version"], host, port, os.environ.get("NODE_NAME"), os.environ.get("REGION")),
        flush=True,
    )
    try:
        httpd.serve_forever()
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
