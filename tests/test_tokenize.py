import random

import chess
import torch

from trapfish import _compat

_compat.install()
from maia3.dataset import tokenize_board  # noqa: E402

from trapfish.human import fast_tokenize  # noqa: E402


def random_positions(n=300, seed=1):
    rng = random.Random(seed)
    out = []
    for _ in range(n):
        b = chess.Board()
        for _ in range(rng.randint(0, 60)):
            moves = list(b.legal_moves)
            if not moves:
                break
            b.push(rng.choice(moves))
        out.append(b)
    return out


def test_fast_tokenize_matches_maia():
    for b in random_positions():
        assert torch.equal(fast_tokenize(b), tokenize_board(b)), b.fen()


def test_compat_rmsnorm_matches_formula():
    x = torch.randn(4, 64, 32)
    norm = _compat.RMSNorm(32)
    with torch.no_grad():
        norm.weight.copy_(torch.rand(32))
    expected = x / torch.sqrt(x.pow(2).mean(-1, keepdim=True) + torch.finfo(x.dtype).eps) * norm.weight
    assert torch.allclose(norm(x), expected, atol=1e-6)
