"""Objective evaluation with Stockfish (optional).

Used to show how each candidate move scores against perfect play, so the gap
between "what wins against a human" and "what is objectively best" is visible,
and to judge match games. Trapfish's own search scores positions with Maia only.
"""

from __future__ import annotations

import os
import shutil
from dataclasses import dataclass

import chess
import chess.engine

SEARCH_PATHS = ("/opt/homebrew/bin/stockfish", "/usr/local/bin/stockfish", "/usr/games/stockfish")


def find_stockfish() -> str | None:
    env = os.environ.get("TRAPFISH_STOCKFISH")
    if env:
        return env
    found = shutil.which("stockfish")
    if found:
        return found
    for p in SEARCH_PATHS:
        if os.path.exists(p):
            return p
    return None


@dataclass(frozen=True)
class ObjectiveEval:
    cp: int | None        # centipawns for the side to move (None if mate)
    mate: int | None      # moves to mate for the side to move (negative = getting mated)
    score: float          # expected score for the side to move, from Stockfish's WDL model

    def flipped(self) -> "ObjectiveEval":
        """The same evaluation from the other side's point of view."""
        return ObjectiveEval(
            cp=None if self.cp is None else -self.cp,
            mate=None if self.mate is None else -self.mate,
            score=1.0 - self.score,
        )

    def label(self) -> str:
        if self.mate is not None:
            return f"M{self.mate}" if self.mate > 0 else f"-M{-self.mate}"
        return f"{self.cp / 100:+.2f}"


class Stockfish:
    def __init__(self, path: str | None = None, threads: int = 2, hash_mb: int = 128):
        path = path or find_stockfish()
        if path is None:
            raise FileNotFoundError("Stockfish not found. Install it (brew install stockfish) "
                                    "or set TRAPFISH_STOCKFISH to the binary's path.")
        self.engine = chess.engine.SimpleEngine.popen_uci(path)
        self.engine.configure({"Threads": threads, "Hash": hash_mb})

    def evaluate(self, board: chess.Board, depth: int = 14) -> ObjectiveEval:
        info = self.engine.analyse(board, chess.engine.Limit(depth=depth))
        pov = info["score"].pov(board.turn)
        wdl = pov.wdl(model="sf", ply=board.ply())
        return ObjectiveEval(cp=pov.score(), mate=pov.mate(), score=wdl.expectation())

    def close(self):
        self.engine.quit()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
