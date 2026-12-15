"""Compatibility shims.

Maia-3 imports ``torch.nn.RMSNorm``, which first shipped in torch 2.4. The last
torch release for Intel Macs is 2.2.2, so we provide an equivalent module with
the same parameter names (so checkpoints load) and the same maths.
"""

import torch
import torch.nn as nn


class RMSNorm(nn.Module):
    def __init__(self, normalized_shape, eps=None, elementwise_affine=True, device=None, dtype=None):
        super().__init__()
        if isinstance(normalized_shape, int):
            normalized_shape = (normalized_shape,)
        self.normalized_shape = tuple(normalized_shape)
        self.eps = eps
        self.elementwise_affine = elementwise_affine
        if elementwise_affine:
            self.weight = nn.Parameter(torch.ones(self.normalized_shape, device=device, dtype=dtype))
        else:
            self.register_parameter("weight", None)

    def forward(self, x):
        dims = tuple(range(-len(self.normalized_shape), 0))
        eps = self.eps if self.eps is not None else torch.finfo(x.dtype).eps
        out = x * torch.rsqrt(x.pow(2).mean(dim=dims, keepdim=True) + eps)
        if self.weight is not None:
            out = out * self.weight
        return out


def install():
    if not hasattr(nn, "RMSNorm"):
        nn.RMSNorm = RMSNorm
