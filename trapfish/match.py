"""Matches: does playing for expected score beat sound play against human-like opponents?

Two bots, identical except for how they treat the opponent's moves:
  * trapfish : averages over the opponent's likely replies (expectimax)
  * minimax  : assumes the opponent finds the best reply among all legal moves
Both use the same Maia model, depth and leaf evaluation, so any difference in
score comes from expectimax vs minimax alone.

The opponent is a (by default larger) Maia model sampling moves from its
predicted distribution, i.e. a simulated human at the given rating.

Pairing: game i uses the same opening and colours for both bots, so the
comparison is on equal footing. Games are judged by Stockfish (see `adjudicate`).
Results are appended as JSON lines so a long run can be stopped and resumed.
"""

from __future__ import annotations

import argparse
import json
import random
import time
from pathlib import Path

import chess
import torch

from .human import HumanModel
from .oracle import Stockfish
from .search import ExpectimaxSearcher, SearchConfig

RESIGN_CP = 600          # adjudicate a win when Stockfish says ±6 pawns ...
RESIGN_PLIES = 4         # ... for this many consecutive plies
MAX_PLIES = 200          # then judge: ±2 pawns or more = win, otherwise draw
FINAL_CP = 200


def sample_move(policy: dict[chess.Move, float], rng: random.Random) -> chess.Move:
    moves, probs = zip(*policy.items())
    return rng.choices(moves, weights=probs, k=1)[0]


def white_cp(sf: Stockfish, board: chess.Board, depth: int) -> int:
    ev = sf.evaluate(board, depth=depth)
    cp = ev.cp if ev.cp is not None else (100_000 if ev.mate > 0 else -100_000)
    return cp if board.turn == chess.WHITE else -cp


def play_game(index: int, mode: str, elo: int, bot_model: HumanModel, opp_model: HumanModel,
              sf: Stockfish, depth: int, opening_plies: int, sf_depth: int, seed: int) -> dict:
    rng = random.Random(seed * 100_003 + index)
    bot_color = chess.WHITE if index % 2 == 0 else chess.BLACK
    board = chess.Board()

    # Opening: both sides sampled from Maia at the opponent's rating (same for both bots).
    open_rng = random.Random(seed * 7_919 + index)
    for _ in range(opening_plies):
        ev = bot_model.evaluate_one(board, elo, elo)
        board.push(sample_move(ev.policy, open_rng))
    opening = [m.uci() for m in board.move_stack]

    searcher = ExpectimaxSearcher(bot_model, SearchConfig(
        opp_elo=elo, depth=depth, refine=0 if depth <= 2 else 10,
        opponent="human" if mode == "trapfish" else "worst"))

    evals = []           # Stockfish eval (White's view, centipawns) after every ply
    bot_seconds = 0.0
    streak_side, streak = None, 0
    reason = None
    while True:
        outcome = board.outcome(claim_draw=True)
        if outcome is not None:
            reason = outcome.termination.name.lower()
            white_score = 1.0 if outcome.winner == chess.WHITE else 0.0 if outcome.winner == chess.BLACK else 0.5
            break
        if board.ply() >= MAX_PLIES:
            cp = evals[-1] if evals else 0
            reason = "move_limit"
            white_score = 1.0 if cp >= FINAL_CP else 0.0 if cp <= -FINAL_CP else 0.5
            break

        if board.turn == bot_color:
            t = time.time()
            move = searcher.search(board).best.move
            bot_seconds += time.time() - t
        else:
            ev = opp_model.evaluate_one(board, elo, elo)
            move = sample_move(ev.policy, rng)
        board.push(move)

        cp = white_cp(sf, board, sf_depth)
        evals.append(cp)
        side = chess.WHITE if cp >= RESIGN_CP else chess.BLACK if cp <= -RESIGN_CP else None
        streak = streak + 1 if side is not None and side == streak_side else (1 if side is not None else 0)
        streak_side = side
        if streak >= RESIGN_PLIES:
            reason = "adjudicated"
            white_score = 1.0 if side == chess.WHITE else 0.0
            break

        # Keep memory flat across long runs.
        if len(bot_model._cache) > 200_000:
            bot_model._cache.clear()

    bot_score = white_score if bot_color == chess.WHITE else 1.0 - white_score
    return {
        "game": index, "mode": mode, "elo": elo, "depth": depth,
        "bot_color": "white" if bot_color == chess.WHITE else "black",
        "score": bot_score, "reason": reason, "plies": board.ply(),
        "opening": opening, "moves": [m.uci() for m in board.move_stack[len(opening):]],
        "evals": evals, "bot_seconds": round(bot_seconds, 1),
    }


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--mode", choices=["trapfish", "minimax"], required=True)
    p.add_argument("--elo", type=int, required=True)
    p.add_argument("--games", type=int, default=100)
    p.add_argument("--depth", type=int, default=2)
    p.add_argument("--bot-model", default="maia3-5m")
    p.add_argument("--opp-model", default="maia3-23m")
    p.add_argument("--opening-plies", type=int, default=4)
    p.add_argument("--sf-depth", type=int, default=10)
    p.add_argument("--threads", type=int, default=2, help="torch threads for this process")
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--out", required=True)
    args = p.parse_args(argv)

    torch.set_num_threads(args.threads)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    done = set()
    if out.exists():
        done = {json.loads(line)["game"] for line in out.read_text().splitlines() if line.strip()}

    bot_model = HumanModel(args.bot_model)
    opp_model = bot_model if args.opp_model == args.bot_model else HumanModel(args.opp_model)
    with Stockfish(threads=1, hash_mb=32) as sf:
        for i in range(args.games):
            if i in done:
                continue
            t = time.time()
            rec = play_game(i, args.mode, args.elo, bot_model, opp_model, sf, args.depth,
                            args.opening_plies, args.sf_depth, args.seed)
            rec["seconds"] = round(time.time() - t, 1)
            with out.open("a") as f:
                f.write(json.dumps(rec) + "\n")
            print(f"game {i}: {rec['mode']} as {rec['bot_color']} scored {rec['score']} "
                  f"({rec['reason']}, {rec['plies']} plies, {rec['seconds']}s)", flush=True)


if __name__ == "__main__":
    main()
