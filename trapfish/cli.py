"""Command-line interface.

    trapfish analyze [--fen FEN | --moves "e4 e5 Nf3 ..."] --elo 1500
"""

from __future__ import annotations

import argparse
import sys
import time

import chess

from .oracle import Stockfish, find_stockfish
from .search import ExpectimaxSearcher, SearchConfig


def build_board(fen: str | None, moves: str | None) -> chess.Board:
    board = chess.Board(fen) if fen else chess.Board()
    for tok in (moves or "").replace(",", " ").split():
        if tok[0].isdigit():  # move numbers like "1." or "12..."
            tok = tok.lstrip("0123456789.")
            if not tok:
                continue
        try:
            board.push_san(tok)
        except ValueError:
            board.push_uci(tok)
    return board


def add_search_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--fen", help="Starting position (default: the initial position)")
    p.add_argument("--moves", help='Moves played from the start position, SAN or UCI, e.g. "e4 e5 Nf3 Nc6"')
    p.add_argument("--elo", type=int, default=1500, help="Opponent's rating")
    p.add_argument("--bot-elo", type=int, default=None,
                   help="Rating the model assumes for our side (default: same as the opponent)")
    p.add_argument("--depth", type=int, default=4, help="Search depth in plies")
    p.add_argument("--refine", type=int, default=10,
                   help="Search every move narrowly first, then this many at full width (0 = all at full width)")
    p.add_argument("--show", type=int, default=10, help="Rows to print")
    p.add_argument("--model", default="maia3-5m", help="Maia-3 model: maia3-5m, maia3-23m or maia3-79m")
    p.add_argument("--no-stockfish", action="store_true", help="Skip the Stockfish column even if installed")
    p.add_argument("--sf-depth", type=int, default=14)


def cmd_analyze(args) -> int:
    from .human import HumanModel  # heavy import; keep --help fast

    board = build_board(args.fen, args.moves)
    print(board.unicode(invert_color=True, borders=False) if sys.stdout.isatty() else board)
    print(f"\n{'White' if board.turn else 'Black'} to move (us) · opponent {args.elo} · "
          f"depth {args.depth} · model {args.model}\n")

    human = HumanModel(args.model)
    sf = None
    if not args.no_stockfish and find_stockfish():
        sf = Stockfish()

    cfg = SearchConfig(opp_elo=args.elo, bot_elo=args.bot_elo, depth=args.depth, refine=args.refine)
    t0 = time.time()
    result = ExpectimaxSearcher(human, cfg).search(board)
    elapsed = time.time() - t0

    shown = result.moves[:args.show]
    objective = {}
    if sf:
        for m in shown:
            b = board.copy()
            b.push(m.move)
            # Stockfish scores for the side to move (the opponent); flip to our side.
            objective[m.move] = sf.evaluate(b, depth=args.sf_depth).flipped()

    header = f"{'move':<8}{'EV':>7}{'no-search':>11}"
    if sf:
        header += f"{'stockfish':>11}{'trap':>7}"
    header += "   likely replies (probability → EV after reply)"
    print(header)
    print("-" * len(header))
    for m in shown:
        san = m.san if m.full_width else m.san + "*"
        line = f"{san:<8}{m.ev * 100:>6.1f}%{m.static * 100:>10.1f}%"
        if sf:
            obj = objective[m.move]
            # Expected score gained over the objective value: positive means the move is a practical trap.
            line += f"{obj.label():>11}{(m.ev - obj.score) * 100:>+6.0f}"
        replies = ", ".join(f"{san} {p * 100:.0f}%→{v * 100:.0f}" for san, p, v in m.replies[:4])
        line += "   " + replies
        print(line)

    if not all(m.full_width for m in shown):
        print(f"* narrow search only (not among the {args.refine} moves re-searched at full width)")
    best = result.best
    print(f"\nTrapfish plays {best.san}: expected score {best.ev * 100:.1f}% against a {args.elo} opponent.")
    if sf:
        obj_best = max(shown, key=lambda m: objective[m.move].score)
        if obj_best.move != best.move:
            print(f"Stockfish's choice among these is {obj_best.san} "
                  f"(EV {obj_best.ev * 100:.1f}% against this opponent).")
    print(f"({result.positions_evaluated} positions evaluated in {elapsed:.1f}s)")
    if sf:
        sf.close()
    return 0


def cmd_web(args) -> int:
    from .web import serve
    serve(port=args.port, model=args.model)
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="trapfish", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("analyze", help="Rank moves by expected score against a human opponent")
    add_search_args(p)
    p.set_defaults(func=cmd_analyze)
    w = sub.add_parser("web", help="Play against Trapfish in your browser")
    w.add_argument("--port", type=int, default=8765)
    w.add_argument("--model", default="maia3-5m")
    w.set_defaults(func=cmd_web)
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
