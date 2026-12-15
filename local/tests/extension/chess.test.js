import test from 'node:test';
import assert from 'node:assert/strict';
import { positionFromPieces, legalMoves, suggestMoves, analyzeChess, isCheckmate, moveToUci } from '../../apps/extension/shared/chess.js';

const START = [];
const back = 'rnbqkbnr';
for (let i = 0; i < 8; i++) {
  const f = 'abcdefgh'[i];
  START.push({ sq: f + '8', p: 'b' + back[i] }, { sq: f + '7', p: 'bp' }, { sq: f + '2', p: 'wp' }, { sq: f + '1', p: 'w' + back[i] });
}

test('start position has 20 legal moves', () => {
  assert.equal(legalMoves(positionFromPieces(START, { turn: 'w' })).length, 20);
});
test('fool\'s mate is checkmate', () => {
  const p = START.filter((x) => !['f2', 'g2', 'e7', 'd8'].includes(x.sq));
  p.push({ sq: 'f3', p: 'wp' }, { sq: 'g4', p: 'wp' }, { sq: 'e5', p: 'bp' }, { sq: 'h4', p: 'bq' });
  assert.equal(isCheckmate(positionFromPieces(p, { turn: 'w' })), true);
});
test('engine takes a hanging queen and finds mate in one', () => {
  const pos = positionFromPieces([{ sq: 'a1', p: 'wk' }, { sq: 'h8', p: 'bk' }, { sq: 'd4', p: 'wq' }, { sq: 'd8', p: 'bq' }], { turn: 'w' });
  assert.equal(suggestMoves(pos, { maxDepth: 2 })[0].move, 'd4d8');
  const mate = positionFromPieces([{ sq: 'g6', p: 'wk' }, { sq: 'h8', p: 'bk' }, { sq: 'a1', p: 'wr' }], { turn: 'w' });
  assert.equal(suggestMoves(mate, { maxDepth: 3 })[0].move, 'a1a8');
});
test('analyze: black to move after e4 with flipped board', () => {
  const p = START.map((x) => (x.sq === 'e2' ? { sq: 'e4', p: 'wp' } : x));
  const a = analyzeChess({ pieces: p, lastMove: ['e2', 'e4'], flipped: true }, { allowEngine: true });
  assert.equal(a.turn, 'b');
  assert.equal(a.yourTurn, true);
  assert.equal(a.legalMovesUci.length, 20);
  assert.ok(a.suggested.length > 0);
});
