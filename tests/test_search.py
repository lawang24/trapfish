"""Search tests with a scripted stand-in for Maia, so they run without model weights."""

import chess
import pytest

from trapfish.human import HumanEval
from trapfish.search import ExpectimaxSearcher, SearchConfig


class FakeHuman:
    """Uniform policy unless scripted; static score 0.5 unless scripted (side-to-move view)."""

    def __init__(self, policies=None, scores=None):
        self.policies = policies or {}   # fen prefix -> {san: prob}
        self.scores = scores or {}       # fen prefix -> score for side to move
        self.positions_evaluated = 0

    @staticmethod
    def _key(board):
        return " ".join(board.fen().split()[:4])

    def evaluate(self, boards, self_elo, oppo_elo):
        out = []
        for b in boards:
            self.positions_evaluated += 1
            k = self._key(b)
            moves = list(b.legal_moves)
            if k in self.policies:
                scripted = {b.parse_san(san): p for san, p in self.policies[k].items()}
                rest = [m for m in moves if m not in scripted]
                left = max(0.0, 1.0 - sum(scripted.values()))
                policy = dict(scripted)
                policy.update({m: left / len(rest) for m in rest} if rest else {})
            else:
                policy = {m: 1.0 / len(moves) for m in moves} if moves else {}
            s = self.scores.get(k, 0.5)
            out.append(HumanEval(policy=policy, wdl=(s, 0.0, 1.0 - s)))
        return out


def search(board, human, **cfg):
    return ExpectimaxSearcher(human, SearchConfig(**cfg)).search(board)


def test_finds_mate_in_one():
    # White mates with Qxf7#.
    board = chess.Board("r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4")
    result = search(board, FakeHuman(), depth=2, refine=0)
    assert result.best.san == "Qxf7#"
    assert result.best.ev == 1.0


def test_chance_node_averages_by_human_probability():
    # One ply for us, one for them. After 1.e4 the opponent is scripted to play
    # 1...e5 (70%) or 1...c5 (30%); leaf scores are scripted per resulting position.
    board = chess.Board()
    after_e4 = chess.Board()
    after_e4.push_san("e4")
    e5 = after_e4.copy()
    e5.push_san("e5")
    c5 = after_e4.copy()
    c5.push_san("c5")
    key = FakeHuman._key
    human = FakeHuman(
        policies={key(after_e4): {"e5": 0.7, "c5": 0.3}},
        # Scores are for the side to move (White, at these leaves).
        scores={key(e5): 0.9, key(c5): 0.2, key(after_e4): 0.5},
    )
    result = search(board, human, depth=2, refine=0, opp_mass=1.0, opp_min_prob=0.0, opp_max_moves=2)
    e4 = next(m for m in result.moves if m.san == "e4")
    # Covered mass is 1.0, so no tail term: 0.7 * 0.9 + 0.3 * 0.2
    assert e4.ev == pytest.approx(0.69)


def test_unsearched_replies_use_the_position_estimate():
    board = chess.Board()
    after_e4 = chess.Board()
    after_e4.push_san("e4")
    e5 = after_e4.copy()
    e5.push_san("e5")
    key = FakeHuman._key
    human = FakeHuman(
        policies={key(after_e4): {"e5": 0.6}},
        scores={key(e5): 1.0, key(after_e4): 0.3},  # after 1.e4 Black to move scores 0.3 -> White 0.7
    )
    result = search(board, human, depth=2, refine=0, opp_mass=0.5, opp_max_moves=1)
    e4 = next(m for m in result.moves if m.san == "e4")
    assert e4.ev == pytest.approx(0.6 * 1.0 + 0.4 * 0.7)


def test_prefers_trap_over_safe_move_when_opponent_usually_errs():
    # Two candidate moves for White: a "safe" move worth 0.55 whatever Black does,
    # and a "trap" where 80% of replies lose for Black (0.95) and 20% refute it (0.10).
    # Expected value of the trap: 0.8 * 0.95 + 0.2 * 0.10 = 0.78 > 0.55.
    board = chess.Board()
    key = FakeHuman._key
    trap, safe = board.copy(), board.copy()
    trap.push_san("e4")
    safe.push_san("d4")
    blunder, refute = trap.copy(), trap.copy()
    blunder.push_san("a6")
    refute.push_san("e5")
    policies = {key(trap): {"a6": 0.8, "e5": 0.2}}
    scores = {key(blunder): 0.95, key(refute): 0.10, key(trap): 0.5}
    for mv in safe.legal_moves:
        after = safe.copy()
        after.push(mv)
        scores[key(after)] = 0.55
    human = FakeHuman(policies=policies, scores=scores)
    result = search(board, human, depth=2, refine=0, opp_mass=1.0, opp_min_prob=0.0, opp_max_moves=25)
    by_san = {m.san: m.ev for m in result.moves}
    assert by_san["e4"] == pytest.approx(0.78)
    assert by_san["d4"] == pytest.approx(0.55)
    assert result.best.san == "e4"


def test_refine_keeps_full_width_moves_first():
    board = chess.Board()
    result = search(board, FakeHuman(), depth=2, refine=5)
    assert all(m.full_width for m in result.moves[:5])
    assert not any(m.full_width for m in result.moves[5:])
    assert len(result.moves) == 20


def test_worst_case_mode_rejects_the_trap():
    # Same tree as the trap test, but assuming the opponent always finds the refutation.
    board = chess.Board()
    key = FakeHuman._key
    trap, safe = board.copy(), board.copy()
    trap.push_san("e4")
    safe.push_san("d4")
    blunder, refute = trap.copy(), trap.copy()
    blunder.push_san("a6")
    refute.push_san("e5")
    scores = {key(blunder): 0.95, key(refute): 0.10}
    for mv in safe.legal_moves:
        after = safe.copy()
        after.push(mv)
        scores[key(after)] = 0.55
    human = FakeHuman(policies={key(trap): {"a6": 0.8, "e5": 0.2}}, scores=scores)
    result = search(board, human, depth=2, refine=0, opponent="worst")
    by_san = {m.san: m.ev for m in result.moves}
    assert by_san["e4"] <= 0.10
    assert result.best.san != "e4"
