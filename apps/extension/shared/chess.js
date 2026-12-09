// @ts-check
// Small, dependency-free chess toolkit: position from a board scrape, legal moves, and a modest alpha-beta engine.
// Used so the agent never plays an illegal move and (vs computer opponents only) gets sound candidate moves.

const FILES = 'abcdefgh';
const VAL = { p: 100, n: 320, b: 335, r: 500, q: 950, k: 0 };
const KN = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];
const KG = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
const ORTH = [[1, 0], [-1, 0], [0, 1], [0, -1]];

/** board[r][f]: r=0 is rank 8. Pieces 'P','n',… (uppercase white). */
export function emptyBoard() {
  return Array.from({ length: 8 }, () => Array(8).fill(''));
}

export function sqToRC(sq) {
  return [8 - Number(sq[1]), FILES.indexOf(sq[0])];
}
export function rcToSq(r, f) {
  return FILES[f] + (8 - r);
}
const isWhite = (p) => p && p === p.toUpperCase();

/** pieces: [{sq:'e4', p:'wp'|'bn'|…}] → position */
export function positionFromPieces(pieces, { turn = 'w', moveText = '' } = {}) {
  const board = emptyBoard();
  for (const { sq, p } of pieces) {
    if (!/^[a-h][1-8]$/.test(sq) || !/^[wb][pnbrqk]$/.test(p)) continue;
    const [r, f] = sqToRC(sq);
    board[r][f] = p[0] === 'w' ? p[1].toUpperCase() : p[1];
  }
  const castle = inferCastling(board, moveText);
  return { board, turn, castle, ep: null };
}

function inferCastling(board, moveText) {
  const toks = String(moveText || '').replace(/\d+\.(\.\.)?/g, ' ').split(/\s+/).filter(Boolean);
  const moved = { w: { k: false, r: false }, b: { k: false, r: false } };
  toks.forEach((t, i) => {
    const c = i % 2 === 0 ? 'w' : 'b';
    if (/^O-O/.test(t) || /^K/.test(t)) moved[c].k = true;
    if (/^R/.test(t)) moved[c].r = true;
  });
  const c = { K: false, Q: false, k: false, q: false };
  if (!moved.w.k && board[7][4] === 'K') {
    c.K = board[7][7] === 'R' && !moved.w.r;
    c.Q = board[7][0] === 'R' && !moved.w.r;
  }
  if (!moved.b.k && board[0][4] === 'k') {
    c.k = board[0][7] === 'r' && !moved.b.r;
    c.q = board[0][0] === 'r' && !moved.b.r;
  }
  return c;
}

function attacked(board, r, f, byWhite) {
  const pawnR = byWhite ? r + 1 : r - 1;
  for (const df of [-1, 1]) {
    const ff = f + df;
    if (pawnR >= 0 && pawnR < 8 && ff >= 0 && ff < 8 && board[pawnR][ff] === (byWhite ? 'P' : 'p')) return true;
  }
  for (const [dr, df] of KN) {
    const rr = r + dr, ff = f + df;
    if (rr >= 0 && rr < 8 && ff >= 0 && ff < 8 && board[rr][ff] === (byWhite ? 'N' : 'n')) return true;
  }
  for (const [dr, df] of KG) {
    const rr = r + dr, ff = f + df;
    if (rr >= 0 && rr < 8 && ff >= 0 && ff < 8 && board[rr][ff] === (byWhite ? 'K' : 'k')) return true;
  }
  const slide = (dirs, a, b) => {
    for (const [dr, df] of dirs) {
      let rr = r + dr, ff = f + df;
      while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) {
        const p = board[rr][ff];
        if (p) {
          if (p === (byWhite ? a : a.toLowerCase()) || p === (byWhite ? b : b.toLowerCase())) return true;
          break;
        }
        rr += dr; ff += df;
      }
    }
    return false;
  };
  return slide(DIAG, 'B', 'Q') || slide(ORTH, 'R', 'Q');
}

function findKing(board, white) {
  const k = white ? 'K' : 'k';
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) if (board[r][f] === k) return [r, f];
  return null;
}

export function inCheck(board, white) {
  const k = findKing(board, white);
  return k ? attacked(board, k[0], k[1], !white) : false;
}

function pseudoMoves(pos, white) {
  const { board, castle } = pos;
  const out = [];
  const add = (r, f, rr, ff, extra = {}) => out.push({ r, f, rr, ff, ...extra });
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const p = board[r][f];
      if (!p || isWhite(p) !== white) continue;
      const t = p.toLowerCase();
      if (t === 'p') {
        const dir = white ? -1 : 1, start = white ? 6 : 1, last = white ? 0 : 7;
        const r1 = r + dir;
        if (r1 >= 0 && r1 < 8 && !board[r1][f]) {
          if (r1 === last) for (const pr of 'qrbn') add(r, f, r1, f, { promo: pr });
          else {
            add(r, f, r1, f);
            if (r === start && !board[r + 2 * dir][f]) add(r, f, r + 2 * dir, f);
          }
        }
        for (const df of [-1, 1]) {
          const ff = f + df;
          if (ff < 0 || ff > 7 || r1 < 0 || r1 > 7) continue;
          const tgt = board[r1][ff];
          if (!tgt && pos.ep === rcToSq(r1,ff) && board[r][ff] === (white ? 'p' : 'P')) {
            add(r,f,r1,ff,{ enPassant:true });
          } else if (tgt && isWhite(tgt) !== white) {
            if (r1 === last) for (const pr of 'qrbn') add(r, f, r1, ff, { promo: pr });
            else add(r, f, r1, ff);
          }
        }
      } else if (t === 'n' || t === 'k') {
        for (const [dr, df] of t === 'n' ? KN : KG) {
          const rr = r + dr, ff = f + df;
          if (rr < 0 || rr > 7 || ff < 0 || ff > 7) continue;
          const tgt = board[rr][ff];
          if (!tgt || isWhite(tgt) !== white) add(r, f, rr, ff);
        }
        if (t === 'k') {
          const row = white ? 7 : 0;
          if (r === row && f === 4 && !inCheck(board, white)) {
            const ks = white ? castle.K : castle.k, qs = white ? castle.Q : castle.q;
            if (ks && !board[row][5] && !board[row][6] && !attacked(board, row, 5, !white) && !attacked(board, row, 6, !white)) add(r, f, row, 6, { castle: 'k' });
            if (qs && !board[row][1] && !board[row][2] && !board[row][3] && !attacked(board, row, 3, !white) && !attacked(board, row, 2, !white)) add(r, f, row, 2, { castle: 'q' });
          }
        }
      } else {
        const dirs = t === 'b' ? DIAG : t === 'r' ? ORTH : [...DIAG, ...ORTH];
        for (const [dr, df] of dirs) {
          let rr = r + dr, ff = f + df;
          while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) {
            const tgt = board[rr][ff];
            if (!tgt) add(r, f, rr, ff);
            else {
              if (isWhite(tgt) !== white) add(r, f, rr, ff);
              break;
            }
            rr += dr; ff += df;
          }
        }
      }
    }
  }
  return out;
}

export function applyMove(pos, m) {
  const board = pos.board.map((row) => row.slice());
  let p = board[m.r][m.f];
  board[m.r][m.f] = '';
  if (m.enPassant) board[m.r][m.ff] = '';
  if (m.promo) p = isWhite(p) ? m.promo.toUpperCase() : m.promo;
  board[m.rr][m.ff] = p;
  if (m.castle === 'k') { board[m.r][5] = board[m.r][7]; board[m.r][7] = ''; }
  if (m.castle === 'q') { board[m.r][3] = board[m.r][0]; board[m.r][0] = ''; }
  const castle = { ...pos.castle };
  if (p === 'K') { castle.K = false; castle.Q = false; }
  if (p === 'k') { castle.k = false; castle.q = false; }
  const touch = [[m.r, m.f], [m.rr, m.ff]].map(([r, f]) => rcToSq(r, f));
  if (touch.includes('h1')) castle.K = false;
  if (touch.includes('a1')) castle.Q = false;
  if (touch.includes('h8')) castle.k = false;
  if (touch.includes('a8')) castle.q = false;
  const ep = p.toLowerCase() === 'p' && Math.abs(m.r-m.rr) === 2 ? rcToSq((m.r+m.rr)/2,m.f) : null;
  return { board, turn: pos.turn === 'w' ? 'b' : 'w', castle, ep };
}

export function legalMoves(pos) {
  const white = pos.turn === 'w';
  return pseudoMoves(pos, white).filter((m) => !inCheck(applyMove(pos, m).board, white));
}

export function moveToUci(m) {
  return rcToSq(m.r, m.f) + rcToSq(m.rr, m.ff) + (m.promo || '');
}

export function isCheckmate(pos) {
  return inCheck(pos.board, pos.turn === 'w') && legalMoves(pos).length === 0;
}
export function isStalemate(pos) {
  return !inCheck(pos.board, pos.turn === 'w') && legalMoves(pos).length === 0;
}

// ---- engine ----
function evaluate(pos) {
  let s = 0;
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const p = pos.board[r][f];
      if (!p) continue;
      const t = p.toLowerCase();
      const white = isWhite(p);
      let v = VAL[t];
      const rr = white ? 7 - r : r; // rows advanced from own side
      const centre = 3.5 - Math.max(Math.abs(f - 3.5), Math.abs(r - 3.5)) / 1;
      if (t === 'p') v += rr * 8 + (f >= 2 && f <= 5 ? rr * 2 : 0);
      else if (t === 'n' || t === 'b') v += centre * 8;
      else if (t === 'q') v += centre * 2;
      else if (t === 'k') v += rr === 0 ? 10 : -rr * 6;
      s += white ? v : -v;
    }
  }
  return s;
}

function order(pos, moves) {
  return moves
    .map((m) => {
      const cap = pos.board[m.rr][m.ff];
      let sc = cap ? 10 * VAL[cap.toLowerCase()] - VAL[pos.board[m.r][m.f].toLowerCase()] : 0;
      if (m.promo) sc += 800;
      return [sc, m];
    })
    .sort((a, b) => b[0] - a[0])
    .map((x) => x[1]);
}

function search(pos, depth, alpha, beta, deadline) {
  const white = pos.turn === 'w';
  const moves = legalMoves(pos);
  if (!moves.length) return inCheck(pos.board, white) ? (white ? -100000 - depth : 100000 + depth) : 0;
  if (depth === 0) return evaluate(pos);
  if (Date.now() > deadline) return evaluate(pos);
  if (white) {
    let best = -Infinity;
    for (const m of order(pos, moves)) {
      best = Math.max(best, search(applyMove(pos, m), depth - 1, alpha, beta, deadline));
      alpha = Math.max(alpha, best);
      if (alpha >= beta) break;
    }
    return best;
  }
  let best = Infinity;
  for (const m of order(pos, moves)) {
    best = Math.min(best, search(applyMove(pos, m), depth - 1, alpha, beta, deadline));
    beta = Math.min(beta, best);
    if (alpha >= beta) break;
  }
  return best;
}

/** Best few moves (iterative deepening, time-boxed). Scores are from White's perspective in centipawns. */
export function suggestMoves(pos, { maxDepth = 4, timeMs = 900, top = 3 } = {}) {
  const white = pos.turn === 'w';
  const moves = legalMoves(pos);
  if (!moves.length) return [];
  const deadline = Date.now() + timeMs;
  let ranked = order(pos, moves).map((m) => ({ m, score: 0 }));
  for (let d = 1; d <= maxDepth; d++) {
    if (Date.now() > deadline) break;
    const scored = [];
    for (const { m } of ranked) {
      scored.push({ m, score: search(applyMove(pos, m), d - 1, -Infinity, Infinity, deadline) });
    }
    scored.sort((a, b) => (white ? b.score - a.score : a.score - b.score));
    ranked = scored;
  }
  return ranked.slice(0, top).map(({ m, score }) => ({ move: moveToUci(m), eval: white ? score : -score }));
}

/** Decide whose turn it is from the highlighted last-move squares (mover's colour = piece on the destination). */
export function inferTurn(pieces, lastMove = [], fallbackPly = 0) {
  const at = (sq) => pieces.find((p) => p.sq === sq)?.p;
  const dests = lastMove.map(at).filter(Boolean);
  if (dests.length === 1) return dests[0][0] === 'w' ? 'b' : 'w';
  if (dests.length === 2) {
    // castling highlights king+rook (same colour) or a capture highlights origin(empty)+dest — both occupied means same colour
    return dests[0][0] === 'w' ? 'b' : 'w';
  }
  return fallbackPly % 2 === 0 ? 'w' : 'b';
}

/** Full analysis for the planner. `mine` is 'w'|'b' (colour at the bottom of the board). */
export function analyzeChess(scrape, { allowEngine = false } = {}) {
  if (!scrape?.pieces?.length || scrape.pieces.length < 2) return null;
  const turn = inferTurn(scrape.pieces, scrape.lastMove || [], 0);
  const pos = positionFromPieces(scrape.pieces, { turn, moveText: scrape.recentMoves || '' });
  const mine = scrape.flipped ? 'b' : 'w';
  const legal = legalMoves(pos).map(moveToUci);
  const out = {
    turn,
    youPlay: mine,
    yourTurn: turn === mine,
    inCheck: inCheck(pos.board, turn === 'w'),
    checkmate: isCheckmate(pos),
    stalemate: isStalemate(pos),
    pieceCount: scrape.pieces.length,
    legalMovesUci: turn === mine ? legal.slice(0, 60) : undefined,
    note: 'Moves are "from+to" e.g. e2e4 (promotion adds q/r/b/n). Use the chess_move action with from/to.',
  };
  if (allowEngine && turn === mine && legal.length) out.suggested = suggestMoves(pos);
  return out;
}
