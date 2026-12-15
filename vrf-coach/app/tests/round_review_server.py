"""TA-4b: serve the round review dumps to the browser preview (test / development only, never bundled).

The dumps are real `round_replay` / `replay_round` / `replay_outline` command output of the 13 local matches, written
by the ignored Rust test `dump_for_the_dual_replay_page` (coordinates: they stay under ~/.vrf-coach, outside the
repository). Layout: <mid8>/{Red,Blue}.json, <mid8>/r<round from 1>.json, outline-<map>.json.
TD-2: `<mid8>/{Red,Blue}.levels.json` (the `tactics_levels` responses, no coordinates) are served from `--levels-dir`
(default ~/.vrf-coach/qa/TD-2/dump, written by the ignored Rust test `dump_levels_for_the_preview`).

    python3 app/tests/round_review_server.py [--port 1436] [--dir ~/.vrf-coach/qa/TA-4b/dump]

Then start the development server with VITE_ROUND_QA=http://127.0.0.1:1436 (maintainers' development notes, "Round review preview").
Test hooks for the read states (phase 2 browser tests): `?status=404` answers 404, `?delay=<ms>` waits first.
"""
import argparse
import http.server
import os
import time
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HOME = Path(os.environ.get('VRF_COACH_HOME') or Path.home() / '.vrf-coach')


class Handler(http.server.SimpleHTTPRequestHandler):
    levels_root = None
    def end_headers(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def do_GET(self):
        q = parse_qs(urlparse(self.path).query)
        if q.get('delay'):
            time.sleep(min(5000, int(q['delay'][0])) / 1000)
        if q.get('status'):
            self.send_error(int(q['status'][0]))
            return
        self.path = urlparse(self.path).path
        if self.path.endswith('.levels.json') and self.levels_root is not None:
            # TD-2: the level facts live in their own dump folder; only the file name crosses over
            rel = self.path.lstrip('/')
            target = (self.levels_root / rel).resolve()
            if self.levels_root not in target.parents or not target.is_file():
                self.send_error(404)
                return
            body = target.read_bytes()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def log_message(self, fmt, *args):  # quiet: the paths name match prefixes only, but keep the console clean
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=1436)
    ap.add_argument('--dir', default=str(HOME / 'qa' / 'TA-4b' / 'dump'))
    ap.add_argument('--levels-dir', default=str(HOME / 'qa' / 'TD-2' / 'dump'))
    a = ap.parse_args()
    levels = Path(a.levels_dir).expanduser()
    Handler.levels_root = levels.resolve() if levels.is_dir() else None
    root = Path(a.dir).expanduser()
    if not root.is_dir():
        raise SystemExit(f'no dumps in {root}: run the ignored Rust test dump_for_the_dual_replay_page first')
    handler = lambda *x, **k: Handler(*x, directory=str(root), **k)  # noqa: E731
    with http.server.ThreadingHTTPServer(('127.0.0.1', a.port), handler) as srv:
        print(f'round review dumps on http://127.0.0.1:{a.port}', flush=True)
        srv.serve_forever()


if __name__ == '__main__':
    main()
