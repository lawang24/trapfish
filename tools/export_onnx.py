"""Export a Maia-3 checkpoint to ONNX for the in-browser engine (site/).

    .venv/bin/python tools/export_onnx.py                 # -> site/models/maia3-5m.onnx
    .venv/bin/python tools/export_onnx.py --check         # also compare against torch
    .venv/bin/python tools/export_onnx.py --quantize-only # just redo the 8-bit copy

Each export also writes an 8-bit copy (<model>-int8.onnx), which the site serves: about a
third of the size and ~20% faster in the browser, with nearly identical outputs
(tests/js/engine.test.mjs checks how close).

Inputs (batch dimension B is dynamic):
    tokens    float32 (B, 64, 96)  8 history frames x 12 piece planes, oldest first
    self_elo  float32 (B,)         rating of the side to move
    oppo_elo  float32 (B,)         rating of the other side
Outputs:
    logits_move  float32 (B, 4352)  Maia's move vocabulary (side-to-move view)
    wdl          float32 (B, 3)     softmaxed value head: loss, draw, win
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn

from trapfish.human import HumanModel

ROOT = Path(__file__).resolve().parent.parent


class Exportable(nn.Module):
    def __init__(self, net):
        super().__init__()
        self.net = net
        self.history = net.cfg.history

    def forward(self, tokens, self_elo, oppo_elo):
        # MAIA3Model.forward drops the trailing clock column; feed it a zero column.
        pad = torch.zeros(tokens.shape[0], 64, 1, dtype=tokens.dtype)
        logits_move, logits_value, _ = self.net(torch.cat([tokens, pad], dim=2), self_elo, oppo_elo)
        return logits_move, torch.softmax(logits_value, dim=-1)


def quantize(src: Path) -> Path:
    """Dynamic int8 quantization of the weights; activations stay float."""
    from onnxruntime.quantization import QuantType, quantize_dynamic

    dst = src.with_name(f"{src.stem}-int8.onnx")
    quantize_dynamic(str(src), str(dst), weight_type=QuantType.QInt8)
    print(f"wrote {dst} ({dst.stat().st_size / 1e6:.1f} MB)")
    return dst


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="maia3-5m")
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument("--check", action="store_true", help="compare onnxruntime against torch")
    ap.add_argument("--quantize-only", action="store_true", help="only rebuild the int8 copy")
    args = ap.parse_args()
    out = args.out or ROOT / "site" / "models" / f"{args.model}.onnx"
    if args.quantize_only:
        quantize(out)
        return
    out.parent.mkdir(parents=True, exist_ok=True)

    human = HumanModel(args.model)
    model = Exportable(human.net).eval()
    planes = 12 * human.cfg.history
    b = 3
    tokens = (torch.rand(b, 64, planes) < 0.05).float()
    elo = torch.tensor([1100.0, 1500.0, 1900.0])

    with torch.no_grad():
        torch.onnx.export(
            model, (tokens, elo, elo.flip(0)), str(out),
            input_names=["tokens", "self_elo", "oppo_elo"],
            output_names=["logits_move", "wdl"],
            dynamic_axes={"tokens": {0: "B"}, "self_elo": {0: "B"}, "oppo_elo": {0: "B"},
                          "logits_move": {0: "B"}, "wdl": {0: "B"}},
            opset_version=17,
            do_constant_folding=True,
        )
    print(f"wrote {out} ({out.stat().st_size / 1e6:.1f} MB)")
    quantize(out)

    if args.check:
        import chess
        import onnxruntime as ort

        sess = ort.InferenceSession(str(out), providers=["CPUExecutionProvider"])
        boards = []
        for moves in ([], ["e2e4"], ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "g8f6"], ["d2d4", "d7d5", "c2c4"]):
            bd = chess.Board()
            for m in moves:
                bd.push_uci(m)
            boards.append(bd)
        toks = torch.stack([human._tokens(bd) for bd in boards])
        n = len(boards)
        se = torch.full((n,), 1300, dtype=torch.long)
        oe = torch.full((n,), 1700, dtype=torch.long)
        with torch.no_grad():
            ref_move, ref_val, _ = human.net(toks, se, oe)
        got_move, got_wdl = sess.run(None, {
            "tokens": toks[:, :, :planes].numpy(),
            "self_elo": se.float().numpy(), "oppo_elo": oe.float().numpy()})
        dm = np.abs(got_move - ref_move.numpy()).max()
        dv = np.abs(got_wdl - torch.softmax(ref_val, -1).numpy()).max()
        print(f"max |move logit diff| = {dm:.2e}, max |wdl diff| = {dv:.2e}")
        assert dm < 1e-3 and dv < 1e-4, "ONNX output does not match torch"


if __name__ == "__main__":
    main()
