"""Record the Python engine's answers so tests/js can check the browser port against them.

    .venv/bin/python tools/make_js_reference.py     # -> tests/js/reference.json
"""

from __future__ import annotations

import json
from pathlib import Path

import chess

from trapfish.web import App, board_from, state

ROOT = Path(__file__).resolve().parent.parent


def from_san(sans: str) -> list[str]:
    b = chess.Board()
    return [b.push_san(s).uci() for s in sans.split()]


GAMES = {
    "start": [],
    "italian": from_san("e4 e5 Nf3 Nc6 Bc4 Nf6"),
    "en_passant": from_san("e4 a6 e5 d5"),
    "castled": from_san("e4 e5 Nf3 Nc6 Bc4 Bc5 O-O Nf6 d3 O-O"),
    "promotion": from_san("a4 b5 axb5 a6 bxa6 Bb7 axb7 Nc6 bxa8=Q"),
    "underpromotion_choice": from_san("a4 b5 axb5 a6 bxa6 Bb7 axb7 Nc6"),
    "scholars_mate": from_san("e4 e5 Bc4 Nc6 Qh5 Nf6 Qxf7#"),
    "stalemate": from_san("e3 a5 Qh5 Ra6 Qxa5 h5 h4 Rah6 Qxc7 f6 Qxd7+ Kf7 Qxb7 Qd3 Qxb8 Qh7 Qxc8 Kg6 Qe6"),
    "threefold_claim_by_move": from_san("Nf3 Nf6 Ng1 Ng8 Nf3 Nf6 Ng1"),
    "threefold": from_san("Nf3 Nf6 Ng1 Ng8 Nf3 Nf6 Ng1 Ng8"),
    "queens_gambit": from_san("d4 d5 c4 e6 Nc3 Nf6 Bg5 Be7"),
}

EVALS = ["start", "italian", "en_passant", "castled", "underpromotion_choice", "queens_gambit"]
BOTS = [("start", 1100, 2), ("italian", 1500, 3), ("queens_gambit", 1900, 3), ("en_passant", 800, 3)]


def main() -> None:
    app = App("maia3-5m")
    out = {"games": GAMES, "states": {}, "evals": {}, "bots": []}
    for name, moves in GAMES.items():
        out["states"][name] = state(board_from(moves))
    for name in EVALS:
        board = board_from(GAMES[name])
        ev = app.human.evaluate_one(board, 1300, 1700)
        out["evals"][name] = {
            "self_elo": 1300, "oppo_elo": 1700,
            "wdl": ev.wdl,
            "top": [(m.uci(), p) for m, p in ev.top(8)],
        }
    for name, elo, depth in BOTS:
        res = app.bot_move(GAMES[name], elo, depth)
        res.pop("seconds")
        out["bots"].append({"game": name, "elo": elo, "depth": depth, "result": res})
        print(f"{name} @ {elo}, depth {depth}: {res['san']} ({res['ev']})")
    path = ROOT / "tests" / "js" / "reference.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(out, indent=1))
    print(f"wrote {path}")


if __name__ == "__main__":
    main()
