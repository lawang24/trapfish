// Chess positions for the search: the bits of python-chess that Trapfish relies on,
// built on chess.js.
//
// For speed this uses chess.js internals (_moves, _makeMove, _undoMove, _moveToSan).
// Its public verbose move list builds two FENs per move and is ~30x slower.
// chess.js is vendored at a pinned version (see site/vendor/chess.js/VERSION), so the
// internals cannot change underneath us; tests/js checks them against python-chess.

import { Chess } from "../vendor/chess.js/chess.js";

const scratch = new Chess();      // shared work board; every use starts with load()
const PIECES = "pnbrqk";
const FILES = "abcdefgh";

const BITS = { CAPTURE: 2, EP_CAPTURE: 8 };

// chess.js squares are 0x88 (a8 = 0); python-chess / Maia squares are a1 = 0.
const sqIndex = x88 => (7 - (x88 >> 4)) * 8 + (x88 & 15);
const sqName = x88 => FILES[x88 & 15] + (8 - (x88 >> 4));

export const uciOf = m => sqName(m.from) + sqName(m.to) + (m.promotion || "");
export const isZeroing = m => m.piece === "p" || (m.flags & (BITS.CAPTURE | BITS.EP_CAPTURE)) !== 0;

export class Pos {
  // Use Pos.start() / pos.child(); fields are filled from the board chess.js holds.
  constructor(board, prev, zeroing) {
    const fen = board.fen();
    const parts = fen.split(" ");
    this.fen = fen;
    this.turn = parts[1];                       // "w" | "b"
    this.placement = parts[0];
    this.key = parts.slice(0, 4).join(" ");      // repetition / cache key
    this.halfmove = +parts[4];
    this.prev = prev;                            // previous position in the game, or null
    this.zeroing = zeroing;                      // was the move into this position a capture or pawn move?
    this.check = board.isCheck();
    this.moves = board._moves({ legal: true });  // chess.js internal move objects
    this.grid = board.board();
    this._outcome = undefined;
    this._frame = null;
    this.lastUci = null;                         // the move that led here
    this._histKey = undefined;
  }

  static start() {
    scratch.reset();
    return new Pos(scratch, null, false);
  }

  static fromUci(ucis) {
    let pos = Pos.start();
    for (const u of ucis) {
      const m = pos.moves.find(x => uciOf(x) === u);
      if (!m) throw new Error(`illegal move ${u}`);
      pos = pos.child(m);
    }
    return pos;
  }

  /** The positions after each of `moves` (default: all legal moves), in one load of the board. */
  children(moves = this.moves) {
    scratch.load(this.fen, { skipValidation: true });
    return moves.map(m => {
      scratch._makeMove(m);
      const p = new Pos(scratch, this, isZeroing(m));
      p.lastUci = uciOf(m);
      scratch._undoMove();
      return p;
    });
  }

  child(move) { return this.children([move])[0]; }

  san(move) {
    scratch.load(this.fen, { skipValidation: true });
    return scratch._moveToSan(move, this.moves);
  }

  findUci(u) { return this.moves.find(m => uciOf(m) === u); }

  /** UCI moves from the start of the game to here. */
  history() {
    const out = [];
    for (let p = this; p.prev; p = p.prev) out.push(p.lastUci);
    return out.reverse();
  }

  // -- draws and game end (python-chess: board.outcome(claim_draw=True)) --------------

  /** How often this position has occurred since the last capture or pawn move, itself included. */
  repetitions(key = this.key) {
    let n = 0;
    for (let p = this; p; p = p.prev) {
      if (p.key === key) n++;
      if (p.zeroing) break;
    }
    return n;
  }

  insufficientMaterial() {
    const pcs = { w: [], b: [] };
    this.grid.forEach((row, r) => row.forEach((sq, f) => {
      if (sq) pcs[sq.color].push({ type: sq.type, dark: (f + (7 - r)) % 2 === 0 });
    }));
    const all = pcs.w.concat(pcs.b);
    const has = (list, t) => list.some(p => p.type === t);
    const side = (own, other) => {
      if (has(own, "p") || has(own, "r") || has(own, "q")) return false;
      if (has(own, "n")) return own.length <= 2 && other.every(p => p.type === "k" || p.type === "q");
      if (has(own, "b")) {
        const bishops = all.filter(p => p.type === "b");
        const same = bishops.every(p => p.dark) || bishops.every(p => !p.dark);
        return same && !has(all, "p") && !has(all, "n");
      }
      return true;
    };
    return side(pcs.w, pcs.b) && side(pcs.b, pcs.w);
  }

  /** null, or { winner: "w"|"b"|null, result, reason } */
  outcome() {
    if (this._outcome !== undefined) return this._outcome;
    const draw = reason => ({ winner: null, result: "1/2-1/2", reason });
    let out = null;
    if (!this.moves.length) {
      out = this.check
        ? { winner: this.turn === "w" ? "b" : "w", result: this.turn === "w" ? "0-1" : "1-0", reason: "checkmate" }
        : draw("stalemate");
    } else if (this.insufficientMaterial()) out = draw("insufficient material");
    else if (this.halfmove >= 150) out = draw("seventyfive moves");
    else if (this.repetitions() >= 5) out = draw("fivefold repetition");
    else if (this.halfmove >= 100 || (this.halfmove >= 99 && this.moves.some(m => !isZeroing(m)))) out = draw("fifty moves");
    else if (this.canClaimThreefold()) out = draw("threefold repetition");
    this._outcome = out;
    return out;
  }

  canClaimThreefold() {
    if (this.repetitions() >= 3) return true;
    // A move into a position seen twice before also lets the mover claim. That needs at
    // least 8 reversible plies (p0 = p4 = p8), so skip the check before then.
    if (this.halfmove < 7) return false;
    scratch.load(this.fen, { skipValidation: true });
    for (const m of this.moves) {
      if (isZeroing(m)) continue;
      scratch._makeMove(m);
      const key = scratch.fen().split(" ").slice(0, 4).join(" ");
      scratch._undoMove();
      if (this.repetitions(key) >= 2) return true;
    }
    return false;
  }

  // -- model inputs -----------------------------------------------------------------

  /** 12 piece planes x 64 squares from the side to move's view (Maia's tokenize_board). */
  frame() {
    if (this._frame) return this._frame;
    const f = new Uint8Array(64 * 12);
    const white = this.turn === "w";
    this.grid.forEach((row, r) => row.forEach((sq, file) => {
      if (!sq) return;
      const rank = white ? 7 - r : r;                 // black to move: flip vertically
      const ch = PIECES.indexOf(sq.type) + (sq.color === this.turn ? 0 : 6);
      f[(rank * 8 + file) * 12 + ch] = 1;
    }));
    this._frame = f;
    return f;
  }

  /** Cache key: this position plus the board placements the model sees as history. */
  histKey(history = 8) {
    if (this._histKey) return this._histKey;
    const parts = [this.key];
    for (let p = this.prev; p && parts.length < history; p = p.prev) parts.push(p.placement);
    this._histKey = parts.join("|");
    return this._histKey;
  }

  /** Maia's move-vocabulary index of each legal move (moves mirrored when black is to move). */
  vocabIndex(m) {
    let from = sqIndex(m.from), to = sqIndex(m.to);
    if (this.turn === "b") { from ^= 56; to ^= 56; }
    if (m.promotion) return 4096 + ((from & 7) * 8 + (to & 7)) * 4 + "qrbn".indexOf(m.promotion);
    return from * 64 + to;
  }
}

/** The JSON the page uses for a position (same fields as trapfish/web.py's state()). */
export function stateOf(pos) {
  const chain = [];
  for (let p = pos; p; p = p.prev) chain.push(p);
  chain.reverse();
  const sans = [];
  for (let i = 1; i < chain.length; i++) {
    const parent = chain[i - 1];
    sans.push(parent.san(parent.findUci(chain[i].lastUci)));
  }
  const out = pos.outcome();
  const moves = pos.history();
  return {
    fen: pos.fen,
    moves,
    sans,
    turn: pos.turn === "w" ? "white" : "black",
    legal: pos.moves.map(uciOf),
    check: pos.check,
    last: moves.length ? moves[moves.length - 1] : null,
    over: out !== null,
    result: out ? out.result : null,
    reason: out ? out.reason : null,
  };
}
