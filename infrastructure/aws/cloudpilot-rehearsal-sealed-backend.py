#!/usr/bin/env python3
"""Disposable sealed-backend fixture for the stopped-worker release rehearsal.

Answers every request with the exact production sealed-dispatch response so
the real SSH forwarding path can be verified end to end. Fixture only.
"""
from http.server import BaseHTTPRequestHandler, HTTPServer


class Sealed(BaseHTTPRequestHandler):
    def _sealed(self):
        body = b"cloudpilot isolated dispatch sealed\n"
        self.send_response(503)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    do_GET = do_HEAD = do_POST = do_PUT = do_DELETE = do_PATCH = _sealed

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    HTTPServer(("127.0.0.1", 18099), Sealed).serve_forever()
