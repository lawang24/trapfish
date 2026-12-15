"""Human move model: a thin, batched, cached wrapper around Maia-3.

Maia-3 ships only a UCI engine, so this module calls the network directly,
the same way ``maia3.uci.Maia3UCIEngine.score_moves`` does.

For a position it returns, from the point of view of the side to move:
  * ``policy``: probability of each legal move for a human at ``self_elo``
    playing an opponent at ``oppo_elo``;
  * ``wdl``:    the network's (win, draw, loss) estimate for that matchup.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace

import chess
import numpy as np
import torch

from . import _compat

_compat.install()

from maia3.dataset import get_historical_tokens  # noqa: E402
from maia3.model_registry import resolve_checkpoint_path, resolve_model_spec  # noqa: E402
from maia3.models import MAIA3Model  # noqa: E402
from maia3.utils import get_all_possible_moves, mirror_move  # noqa: E402

DEFAULT_CACHE = Path(__file__).resolve().parent.parent / "models"

# The model's input defaults (history length, padding) for the built-in checkpoints.
_RUNTIME_DEFAULTS = {"device": "cpu"}


@dataclass(frozen=True)
class HumanEval:
    policy: dict[chess.Move, float]
    wdl: tuple[float, float, float]  # side to move: win, draw, loss

    @property
    def score(self) -> float:
        """Expected score for the side to move (win = 1, draw = 0.5)."""
        w, d, _ = self.wdl
        return w + 0.5 * d

    def top(self, n: int | None = None) -> list[tuple[chess.Move, float]]:
        moves = sorted(self.policy.items(), key=lambda kv: kv[1], reverse=True)
        return moves if n is None else moves[:n]


_BIT_SHIFTS = np.arange(64, dtype=np.uint64)


def fast_tokenize(board: chess.Board) -> torch.Tensor:
    """Same output as maia3.dataset.tokenize_board, computed from bitboards.

    Channels 0-5 are the side to move's pawn..king, 6-11 the opponent's; for black
    to move the board is flipped vertically, as Maia's board.mirror() does.
    """
    white_to_move = board.turn == chess.WHITE
    own, other = (board.occupied_co[chess.WHITE], board.occupied_co[chess.BLACK]) if white_to_move \
        else (board.occupied_co[chess.BLACK], board.occupied_co[chess.WHITE])
    bbs = []
    for color_mask in (own, other):
        for pt_mask in (board.pawns, board.knights, board.bishops, board.rooks, board.queens, board.kings):
            bb = pt_mask & color_mask
            bbs.append(bb if white_to_move else chess.flip_vertical(bb))
    arr = (np.array(bbs, dtype=np.uint64)[:, None] >> _BIT_SHIFTS) & np.uint64(1)  # (12, 64)
    return torch.from_numpy(arr.T.astype(np.float32))


def position_key(board: chess.Board, history: int = 8) -> tuple:
    """Cache key: the current position plus the board placements the model sees as history."""
    key = [board.fen(en_passant="legal").rsplit(" ", 2)[0]]
    b = board.copy()
    for _ in range(history - 1):
        if not b.move_stack:
            break
        b.pop()
        key.append(b.board_fen())
    return tuple(key)


class HumanModel:
    def __init__(self, model: str = "maia3-5m", device: str = "cpu", cache_dir: str | Path | None = None,
                 local_files_only: bool = False):
        spec = resolve_model_spec(model)
        cfg = SimpleNamespace(**_RUNTIME_DEFAULTS, **spec.config)
        cfg.device = device
        path = resolve_checkpoint_path(
            spec,
            cache_dir=str(cache_dir or DEFAULT_CACHE),
            local_files_only=local_files_only,
        )
        net = MAIA3Model(cfg).to(device)
        ckpt = torch.load(path, map_location=device, weights_only=True)
        state = ckpt["model_state_dict"] if isinstance(ckpt, dict) and "model_state_dict" in ckpt else ckpt
        state = {k.replace("smolgen", "gab"): v for k, v in state.items()}
        missing, unexpected = net.load_state_dict(state, strict=False)
        if missing or unexpected:
            raise RuntimeError(f"Checkpoint mismatch: missing={missing[:5]} unexpected={unexpected[:5]}")
        net.eval()

        self.cfg = cfg
        self.net = net
        self.name = spec.display_name
        self.vocab = get_all_possible_moves()
        self.vocab_index = {m: i for i, m in enumerate(self.vocab)}
        self._cache: dict[tuple, HumanEval] = {}
        self.forward_calls = 0
        self.positions_evaluated = 0

    # -- helpers -----------------------------------------------------------

    def _tokens(self, board: chess.Board) -> torch.Tensor:
        # Every history frame is drawn from the side-to-move's point of view of
        # *that* frame, exactly as the UCI wrapper does when it replays moves.
        frames = [fast_tokenize(board)]
        if board.move_stack:
            b = board.copy()
            while len(frames) < self.cfg.history and b.move_stack:
                b.pop()
                frames.append(fast_tokenize(b))
        frames.reverse()
        return get_historical_tokens(frames, self.cfg, base=0.0, inc=0.0, clk_left_before=0.0, clk_ponder=0.0)

    def _legal_indices(self, board: chess.Board) -> tuple[list[chess.Move], list[int]]:
        moves, idxs = [], []
        for mv in board.legal_moves:
            uci = mv.uci() if board.turn == chess.WHITE else mirror_move(mv.uci())
            idx = self.vocab_index.get(uci)
            if idx is not None:
                moves.append(mv)
                idxs.append(idx)
        return moves, idxs

    # -- public API ----------------------------------------------------------

    @torch.no_grad()
    def evaluate(self, boards: list[chess.Board], self_elo: int, oppo_elo: int) -> list[HumanEval]:
        """Evaluate positions in one batch. Elo arguments are for the side to move / the other side."""
        keys = [(position_key(b, self.cfg.history), self_elo, oppo_elo) for b in boards]
        todo = [i for i, k in enumerate(keys) if k not in self._cache]
        # De-duplicate within the batch.
        seen: dict[tuple, int] = {}
        uniq = []
        for i in todo:
            if keys[i] not in seen:
                seen[keys[i]] = len(uniq)
                uniq.append(i)

        if uniq:
            tokens = torch.stack([self._tokens(boards[i]) for i in uniq]).to(self.cfg.device)
            n = len(uniq)
            se = torch.full((n,), int(self_elo), dtype=torch.long, device=self.cfg.device)
            oe = torch.full((n,), int(oppo_elo), dtype=torch.long, device=self.cfg.device)
            logits_move, logits_value, _ = self.net(tokens, se, oe)
            self.forward_calls += 1
            self.positions_evaluated += n
            values = torch.softmax(logits_value.float(), dim=-1).tolist()  # [loss, draw, win]
            for row, i in enumerate(uniq):
                board = boards[i]
                moves, idxs = self._legal_indices(board)
                if moves:
                    probs = torch.softmax(logits_move[row, idxs].float(), dim=-1).tolist()
                    policy = dict(zip(moves, probs))
                else:
                    policy = {}
                loss, draw, win = values[row]
                self._cache[keys[i]] = HumanEval(policy=policy, wdl=(win, draw, loss))

        return [self._cache[k] for k in keys]

    def evaluate_one(self, board: chess.Board, self_elo: int, oppo_elo: int) -> HumanEval:
        return self.evaluate([board], self_elo, oppo_elo)[0]
