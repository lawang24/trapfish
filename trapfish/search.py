"""Expectimax search against a human opponent model.

    our turn    : value = max over our candidate moves
    their turn  : value = sum over their likely moves of P_human(move) * value
    leaf        : expected score from Maia's rating-aware value head

All values are expected score for the side to move at the root (win 1, draw 0.5, loss 0).

The tree is expanded one ply at a time so each ply is a single batched network call.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import chess

from .human import HumanEval, HumanModel


@dataclass
class SearchConfig:
    opp_elo: int = 1500
    bot_elo: int | None = None     # Elo the model assumes for us; None = same as the opponent
    depth: int = 4                 # plies, starting with our move
    refine: int = 10               # root moves re-searched at full width after a narrow pass; 0 = one pass
    narrow_our_width: int = 2      # widths for the narrow first pass
    narrow_opp_moves: int = 3
    our_width: int = 4             # deeper in the tree: our top moves by Maia's policy
    opp_mass: float = 0.90         # search opponent replies until this much probability is covered
    opp_max_moves: int = 6
    opp_min_prob: float = 0.02
    # "human": average over the opponent's likely replies (Trapfish).
    # "worst": assume the opponent finds their best reply among all legal moves
    #          (classic minimax; the control in matches).
    opponent: str = "human"


@dataclass
class Node:
    board: chess.Board
    ply: int
    ours: bool                      # True if the root side is to move here
    static: HumanEval | None = None
    terminal_score: float | None = None   # root-perspective score if the game is over
    children: list["Edge"] = field(default_factory=list)
    value: float | None = None
    covered_mass: float = 0.0       # chance nodes: probability covered by searched replies

    def static_score(self) -> float:
        """Root-perspective score from the leaf evaluator."""
        if self.terminal_score is not None:
            return self.terminal_score
        s = self.static.score
        return s if self.ours else 1.0 - s


@dataclass
class Edge:
    move: chess.Move
    prob: float                     # human probability (chance nodes); 1.0 at our nodes
    node: Node


@dataclass
class MoveReport:
    move: chess.Move
    san: str
    ev: float                       # expected score after this move (searched)
    static: float                   # leaf-evaluator score right after the move (no search)
    replies: list[tuple[str, float, float]]  # (san, probability, value after reply)
    covered_mass: float
    full_width: bool                # False: only the narrow first pass searched it


@dataclass
class SearchResult:
    best: MoveReport
    moves: list[MoveReport]
    root: Node
    positions_evaluated: int


def terminal_score(board: chess.Board, root_turn: chess.Color) -> float | None:
    outcome = board.outcome(claim_draw=True)
    if outcome is None:
        return None
    if outcome.winner is None:
        return 0.5
    return 1.0 if outcome.winner == root_turn else 0.0


class ExpectimaxSearcher:
    def __init__(self, human: HumanModel, config: SearchConfig | None = None):
        self.human = human
        self.cfg = config or SearchConfig()

    # -- tree construction -------------------------------------------------

    def _elos(self, ours: bool) -> tuple[int, int]:
        c = self.cfg
        bot = c.bot_elo if c.bot_elo is not None else c.opp_elo
        return (bot, c.opp_elo) if ours else (c.opp_elo, bot)

    def _evaluate(self, nodes: list[Node]) -> None:
        """Fill in .static for non-terminal nodes, batched by whose turn it is."""
        for ours in (True, False):
            group = [n for n in nodes if n.ours == ours and n.terminal_score is None and n.static is None]
            if group:
                evals = self.human.evaluate([n.board for n in group], *self._elos(ours))
                for n, e in zip(group, evals):
                    n.static = e

    def _make_child(self, parent: Node, move: chess.Move, root_turn: chess.Color) -> Node:
        b = parent.board.copy()
        b.push(move)
        return Node(board=b, ply=parent.ply + 1, ours=not parent.ours,
                    terminal_score=terminal_score(b, root_turn))

    def _opp_moves(self, node: Node, opp_max: int | None = None) -> list[tuple[chess.Move, float]]:
        c = self.cfg
        opp_max = opp_max or c.opp_max_moves
        chosen, mass = [], 0.0
        for mv, p in node.static.top():
            if chosen and (mass >= c.opp_mass or len(chosen) >= opp_max or p < c.opp_min_prob):
                break
            chosen.append((mv, p))
            mass += p
        return chosen

    def search(self, board: chess.Board) -> SearchResult:
        """Two passes at the same depth: a narrow pass over every root move, then a full-width
        pass over the most promising ones. (A shallower first pass would misjudge traps:
        stopping right after our move hides the opponent's coming mistake.)"""
        c = self.cfg
        start = self.human.positions_evaluated
        if c.refine:
            narrow = self._build(board, c.depth, our_width=c.narrow_our_width, opp_max=c.narrow_opp_moves)
            ranked = sorted(narrow.children, key=lambda e: e.node.value, reverse=True)
            keep = [e.move for e in ranked[:c.refine]]
            deep = self._build(board, c.depth, root_moves=keep)
            reports = self._report(deep, full=True) + self._report(narrow, full=False, exclude=set(keep))
        else:
            deep = self._build(board, c.depth)
            reports = self._report(deep, full=True)
        return SearchResult(best=reports[0], moves=reports, root=deep,
                            positions_evaluated=self.human.positions_evaluated - start)

    def _build(self, board: chess.Board, depth: int, root_moves: list[chess.Move] | None = None,
               our_width: int | None = None, opp_max: int | None = None) -> Node:
        c = self.cfg
        our_width = our_width or c.our_width
        root_turn = board.turn
        root = Node(board=board.copy(), ply=0, ours=True, terminal_score=terminal_score(board, root_turn))
        if root.terminal_score is not None:
            raise ValueError("Game is already over")
        self._evaluate([root])

        frontier = [root]
        for _ in range(depth):
            new_children: list[Node] = []
            for node in frontier:
                if node.terminal_score is not None:
                    continue
                if node.ours:
                    # Root: every legal move, since trap moves look bad until searched.
                    # Deeper: our most natural moves according to Maia's policy.
                    if node.ply == 0:
                        moves = root_moves if root_moves is not None else list(node.board.legal_moves)
                    else:
                        moves = [mv for mv, _ in node.static.top(our_width)]
                    for mv in moves:
                        node.children.append(Edge(mv, 1.0, self._make_child(node, mv, root_turn)))
                elif c.opponent == "worst":
                    for mv in node.board.legal_moves:
                        p = node.static.policy.get(mv, 0.0)
                        node.children.append(Edge(mv, p, self._make_child(node, mv, root_turn)))
                    node.covered_mass = 1.0
                else:
                    for mv, p in self._opp_moves(node, opp_max):
                        node.children.append(Edge(mv, p, self._make_child(node, mv, root_turn)))
                    node.covered_mass = sum(e.prob for e in node.children)
                new_children.extend(e.node for e in node.children)
            self._evaluate(new_children)
            frontier = new_children

        self._backup(root)
        return root

    # -- backup and reporting ----------------------------------------------

    def _backup(self, node: Node) -> float:
        if node.terminal_score is not None:
            node.value = node.terminal_score
            return node.value
        searched = node.children
        if not searched:
            node.value = node.static_score()
            return node.value
        if node.ours:
            node.value = max(self._backup(e.node) for e in searched)
        elif self.cfg.opponent == "worst":
            node.value = min(self._backup(e.node) for e in searched)
        else:
            # Replies we did not search share the position's own static estimate.
            tail = max(0.0, 1.0 - node.covered_mass)
            node.value = sum(e.prob * self._backup(e.node) for e in searched) + tail * node.static_score()
        return node.value

    def _report(self, root: Node, full: bool, exclude: set | None = None) -> list[MoveReport]:
        reports = []
        for e in root.children:
            if exclude and e.move in exclude:
                continue
            child = e.node
            replies = []
            for r in child.children:
                replies.append((child.board.san(r.move), r.prob, r.node.value))
            reports.append(MoveReport(
                move=e.move,
                san=root.board.san(e.move),
                ev=child.value,
                static=child.static_score(),
                replies=replies,
                covered_mass=child.covered_mass,
                full_width=full,
            ))
        reports.sort(key=lambda r: r.ev, reverse=True)
        return reports
