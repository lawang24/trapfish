"""Local web app: play against Trapfish in the browser.

    trapfish web            # then open http://localhost:8765

The page is site/index.html, the same file the static (in-browser) site uses. Served
from here it is told to send moves to this server instead of running Maia in the tab.

Stateless JSON API (the page sends the full move list each time):
  POST /api/state {moves}                 -> position info
  POST /api/bot   {moves, elo, depth}     -> Trapfish's reply, its reasoning, and the new position
"""

from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import chess

from .search import ExpectimaxSearcher, SearchConfig

SITE = Path(__file__).resolve().parent.parent / "site"
STATIC_TYPES = {".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8"}
SERVER_FLAG = (b"<!--trapfish:server-->", b"<script>window.TRAPFISH_SERVER = true;</script>")


def board_from(moves: list[str]) -> chess.Board:
    board = chess.Board()
    for uci in moves:
        move = chess.Move.from_uci(uci)
        if move not in board.legal_moves:
            raise ValueError(f"illegal move {uci}")
        board.push(move)
    return board


def state(board: chess.Board) -> dict:
    replay = chess.Board()
    sans = []
    for mv in board.move_stack:
        sans.append(replay.san(mv))
        replay.push(mv)
    outcome = board.outcome(claim_draw=True)
    last = board.move_stack[-1].uci() if board.move_stack else None
    return {
        "fen": board.fen(),
        "moves": [m.uci() for m in board.move_stack],
        "sans": sans,
        "turn": "white" if board.turn == chess.WHITE else "black",
        "legal": [m.uci() for m in board.legal_moves],
        "check": board.is_check(),
        "last": last,
        "over": outcome is not None,
        "result": outcome.result() if outcome else None,
        "reason": outcome.termination.name.replace("_", " ").lower() if outcome else None,
    }


class App:
    def __init__(self, model: str):
        from .human import HumanModel
        self.human = HumanModel(model)
        self.lock = threading.Lock()

    def bot_move(self, moves: list[str], elo: int, depth: int) -> dict:
        board = board_from(moves)
        if board.outcome(claim_draw=True) is not None:
            return {"state": state(board)}
        depth = max(2, min(4, depth))
        cfg = SearchConfig(opp_elo=elo, depth=depth, refine=10 if depth >= 3 else 0)
        with self.lock:
            t = time.time()
            result = ExpectimaxSearcher(self.human, cfg).search(board)
            elapsed = time.time() - t
            if len(self.human._cache) > 300_000:
                self.human._cache.clear()

        best = result.best
        # Trapfish's prediction of your reply: the human-move probabilities under its chosen move.
        chosen = next(e.node for e in result.root.children if e.move == best.move)
        predictions = [(chosen.board.san(e.move), round(e.prob, 3), round(e.node.value, 3))
                       for e in sorted(chosen.children, key=lambda e: -e.prob)]
        candidates = [{
            "san": m.san, "ev": round(m.ev, 3), "static": round(m.static, 3),
            "replies": [(s, round(p, 3), round(v, 3)) for s, p, v in m.replies[:4]],
        } for m in result.moves[:6]]

        board.push(best.move)
        return {
            "move": best.move.uci(),
            "san": best.san,
            "positionEv": round(result.root.value, 3),
            "ev": round(best.ev, 3),
            "candidates": candidates,
            "predictions": predictions,
            "seconds": round(elapsed, 1),
            "state": state(board),
        }


def make_handler(app: App):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):  # keep the terminal quiet
            pass

        def _send(self, code: int, body: bytes, ctype: str):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path in ("/", "/index.html"):
                page = (SITE / "index.html").read_bytes().replace(*SERVER_FLAG)
                self._send(200, page, "text/html; charset=utf-8")
            elif self.path == "/favicon.png":
                self._send(200, (SITE / "favicon.png").read_bytes(), "image/png")
            elif self.path.startswith("/vendor/"):
                path = (SITE / self.path.lstrip("/")).resolve()
                ctype = STATIC_TYPES.get(path.suffix)
                if ctype and path.is_file() and SITE.resolve() in path.parents:
                    self._send(200, path.read_bytes(), ctype)
                else:
                    self._send(404, b"not found", "text/plain")
            else:
                self._send(404, b"not found", "text/plain")

        def do_POST(self):
            try:
                length = int(self.headers.get("Content-Length", 0))
                data = json.loads(self.rfile.read(length) or b"{}")
                moves = data.get("moves", [])
                if self.path == "/api/state":
                    out = {"state": state(board_from(moves))}
                elif self.path == "/api/bot":
                    out = app.bot_move(moves, int(data.get("elo", 1500)), int(data.get("depth", 3)))
                else:
                    self._send(404, b"not found", "text/plain")
                    return
                self._send(200, json.dumps(out).encode(), "application/json")
            except ValueError as exc:
                self._send(400, json.dumps({"error": str(exc)}).encode(), "application/json")

    return Handler


def serve(port: int = 8765, model: str = "maia3-5m") -> None:
    print(f"Loading {model}...", flush=True)
    app = App(model)
    server = ThreadingHTTPServer(("127.0.0.1", port), make_handler(app))
    print(f"Trapfish is ready: http://localhost:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
