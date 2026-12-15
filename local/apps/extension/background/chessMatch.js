import { applyMove, inCheck, legalMoves, moveToUci, suggestMoves } from '../shared/chess.js';

export function wantsLocalChess(goal) {
  return /^(?:please\s+)?(?:play|start)\s+(?:(?:a|another)\s+(?:game of\s+)?)?chess(?:\s+(?:game|match))?(?:\s+(?:against|with|vs\.?)\s+(?:(?:a|the|your|local)\s+)*(?:computer|bot|ai)(?:\s+bot)?)?(?:\s+(?:for me|on your own|please))?[.! ]*$/i.test(goal.replace(/\b(?:easy|medium|hard|beginner|advanced)\s+(?=bot|computer|chess|ai)/ig,'').replace(/\s+(?:on |at )?(?:easy|medium|hard|beginner|advanced)(?: difficulty)?[.! ]*$/i,'').trim());
}

function positionKey(pos, moves) {
  return [pos.board.map(row => row.map(p => p || '.').join('')).join('/'),pos.turn,
    Object.keys(pos.castle).filter(k => pos.castle[k]).join(''),moves.some(m => m.enPassant) ? pos.ep : '-'].join(' ');
}
export function newMatch(goal='') {
  const difficulty=/\b(?:easy|beginner)\b/i.test(goal)?'easy':/\b(?:hard|advanced)\b/i.test(goal)?'hard':'medium';
  const pos = { board: ['rnbqkbnr','pppppppp','........','........','........','........','PPPPPPPP','RNBQKBNR'].map(row => [...row].map(p => p === '.' ? '' : p)),
    turn:'w', castle:{K:true,Q:true,k:true,q:true}, ep:null };
  return { difficulty,pos, moves:[], halfmoves:0, seen:{[positionKey(pos,legalMoves(pos))]:1}, result:'' };
}
function insufficient(board) {
  const pieces = board.flatMap((row,r) => row.map((p,f) => ({piece:p.toLowerCase(),color:(r+f)%2}))).filter(s => s.piece && s.piece !== 'k');
  return !pieces.length || (pieces.length === 1 && /[bn]/.test(pieces[0].piece)) ||
    pieces.every(s => s.piece === 'b' && s.color === pieces[0].color);
}
export function advanceMatch(game) {
  if (game.result) return;
  const pos = game.pos;
  const options = legalMoves(pos);
  const depth=pos.turn==='w'?3:({easy:1,medium:2,hard:4}[game.difficulty]||2);
  const best = suggestMoves(pos,{ maxDepth:depth,timeMs:depth===4?180:80,top:1 })[0];
  const move = options.find(m => moveToUci(m) === best?.move);
  if (!move) throw new Error('No legal move in active match.');
  const zero = pos.board[move.r][move.f].toLowerCase() === 'p' || pos.board[move.rr][move.ff];
  game.halfmoves = zero ? 0 : game.halfmoves + 1;
  game.moves.push(moveToUci(move));
  game.pos = applyMove(pos,move);
  const nextMoves = legalMoves(game.pos);
  const key = positionKey(game.pos,nextMoves);
  game.seen[key] = (game.seen[key] || 0) + 1;
  if (!nextMoves.length) game.result = inCheck(game.pos.board,game.pos.turn === 'w') ? (pos.turn === 'w' ? 'Operator wins by checkmate' : 'The bot wins by checkmate') : 'Draw by stalemate';
  else if (game.seen[key] >= 3) game.result = 'Draw claimed by threefold repetition';
  else if (game.halfmoves >= 100) game.result = 'Draw claimed under the fifty-move rule';
  else if (insufficient(game.pos.board)) game.result = 'Draw by insufficient material';
}
