"""Summarize match results written by trapfish.match.

    python -m trapfish.report results/*.jsonl
"""

from __future__ import annotations

import json
import math
import sys
from collections import defaultdict
from pathlib import Path


def load(paths):
    recs = []
    for p in paths:
        for line in Path(p).read_text().splitlines():
            if line.strip():
                recs.append(json.loads(line))
    return recs


def mean_ci(xs):
    n = len(xs)
    if n == 0:
        return float("nan"), float("nan")
    m = sum(xs) / n
    if n < 2:
        return m, float("nan")
    sd = math.sqrt(sum((x - m) ** 2 for x in xs) / (n - 1))
    return m, 1.96 * sd / math.sqrt(n)


def elo_diff(score):
    score = min(max(score, 1e-3), 1 - 1e-3)
    return -400 * math.log10(1 / score - 1)


def main(argv=None):
    recs = load(argv if argv is not None else sys.argv[1:])
    by = defaultdict(dict)  # (elo) -> mode -> {game: rec}
    for r in recs:
        by[r["elo"]].setdefault(r["mode"], {})[r["game"]] = r

    for elo in sorted(by):
        modes = by[elo]
        print(f"\n=== Opponent: Maia at {elo} ===")
        print(f"{'bot':<10}{'games':>6}{'score':>9}{'±95%':>7}{'W-D-L':>11}{'perf':>7}{'plies to win':>14}{'s/move':>8}")
        for mode in ("trapfish", "minimax"):
            games = list(modes.get(mode, {}).values())
            if not games:
                continue
            scores = [g["score"] for g in games]
            m, ci = mean_ci(scores)
            w = sum(s == 1.0 for s in scores)
            d = sum(s == 0.5 for s in scores)
            l = sum(s == 0.0 for s in scores)
            wins = [g["plies"] for g in games if g["score"] == 1.0]
            bot_moves = sum((len(g["moves"]) + 1) // 2 for g in games)
            spm = sum(g["bot_seconds"] for g in games) / max(1, bot_moves)
            perf = elo_diff(m)
            print(f"{mode:<10}{len(games):>6}{m * 100:>8.1f}%{ci * 100:>6.1f}{f'{w}-{d}-{l}':>11}"
                  f"{perf:>+7.0f}{(sum(wins) / len(wins) if wins else float('nan')):>14.0f}{spm:>8.1f}")

        both = sorted(set(modes.get("trapfish", {})) & set(modes.get("minimax", {})))
        if both:
            diffs = [modes["trapfish"][g]["score"] - modes["minimax"][g]["score"] for g in both]
            m, ci = mean_ci(diffs)
            better = sum(x > 0 for x in diffs)
            worse = sum(x < 0 for x in diffs)
            print(f"paired over {len(both)} games: trapfish − minimax = {m * 100:+.1f} ± {ci * 100:.1f} points "
                  f"(trapfish better in {better}, worse in {worse}, same in {len(both) - better - worse})")


if __name__ == "__main__":
    main()
