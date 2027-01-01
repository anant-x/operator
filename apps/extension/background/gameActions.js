// Fixed entry points and bot moves avoid spending a model turn on predictable decisions.
const DIVE_BEGINS = 'The dive begins.';
const says = (e, re) => !e.disabled && re.test(String(e.text || e.label || '').replace(/[^\p{L}\p{N} ]+/gu, ' ').trim());

/** A round whose clock is running: the page shows its question and takes answers now. */
export const isLiveRound = (observation) => Boolean(observation?.krillion?.accepting && observation.krillion.category);

/** The steps of a dive with only one thing to do: begin it, go down to the next prompt, sit out the countdown. */
function diveStep(task, observation) {
  const round = observation.krillion;
  if (round?.mode !== 'dive' || round.accepting) return null;
  const button = (re) => (observation.elements || []).find((e) => says(e, re));
  const next = button(/^descend$/i);
  if (next) return { action: { type: 'click', operatorId: next.operatorId }, expectedOutcome: 'The next prompt opens.' };
  if (round.category) return { action: { type: 'wait', waitMs: 400 }, expectedOutcome: 'The round opens for answers.' };
  const begin = button(/^begin descent$/i);
  const begun = (task.totalSteps || 0) > 8 || (task.stepHistory || []).some((s) => s.expectedOutcome === DIVE_BEGINS);
  return begin && !begun ? { action: { type: 'click', operatorId: begin.operatorId }, expectedOutcome: DIVE_BEGINS } : null;
}

export function gameAction(task, observation) {
  if (!/\b(play|start|join|beat|win|find (?:me )?(?:a |the )?bot)\b/i.test(task.goal) ||
      /\b(research|review|explain|how to)\b/i.test(task.goal)) return null;
  const chess = /\b(chess|lichess)\b/i.test(task.goal);
  const party = /\bpuffer part(?:y|ies)\b/i.test(task.goal);
  if (!chess && !party && !/\bkrillion\b/i.test(task.goal)) return null;
  if (!task.totalSteps && !task.lastActionResult) {
    const url = chess ? (/lichess/i.test(task.goal) ? 'https://lichess.org/?any#ai' : 'https://www.chess.com/play/computer')
      : party ? 'https://krillion.io/party' : 'https://krillion.io/';
    const current = new URL(observation.url || 'about:blank');
    if (current.hostname !== new URL(url).hostname || (party && current.pathname !== '/party') ||
        (chess && !observation.chess?.detected && current.pathname !== new URL(url).pathname)) {
      return { action: { type: 'navigate', url }, expectedOutcome: 'Requested game lobby opens.' };
    }
  }
  const round = observation.krillion;
  const dive = !chess && !party && diveStep(task, observation);
  if (dive) return dive;
  const bank = task.gameBank;
  if (round?.category && round.accepting && round.answerId && bank?.category === round.category && bank?.remaining?.length &&
      round.feedback.some(s => /already used|already guessed|try again|not accepted|not on the list/i.test(s))) {
    return { action: { type:'type', operatorId:round.answerId, gamePrompt:round.category, text:bank.remaining[0], pressEnter:true },
      gameAnswers:bank.remaining.slice(1), expectedOutcome:'The game accepts the replacement answer.' };
  }
  const board = observation.chess;
  const move = board?.analysis?.suggested?.[0]?.move;
  if (chess && board?.vsComputerHint && board.analysis?.yourTurn && !board.gameOver && move &&
      !observation.hasModal && !task.lastActionResult?.verification?.recoveryRequired) {
    return { action: { type: 'chess_move', from: move.slice(0, 2), to: move.slice(2, 4), promotion: move[4] },
      expectedOutcome: 'The board records the move.' };
  }
  return null;
}

export function answerKey(text){
  return String(text??'').normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
}
export function selectGameAnswer(task,observation,decision){
  const round=observation.krillion;
  const a=decision.action;
  if(!round?.answerId||a.type!=='type'||a.operatorId!==round.answerId)return decision;
  if(!round.accepting||!round.category||a.gamePrompt&&a.gamePrompt!==round.category)throw Error('Round changed or answer entry closed.');
  const used=new Set(task.gameBank?.category===round.category?(task.gameBank.used||[]).map(answerKey):[]);
  const choices=[];
  for(const candidate of [a.text,...(decision.gameAnswers||[])]){
    const key=answerKey(candidate);
    if(!key||used.has(key)||key.length>100||/[\r\n]/.test(candidate))continue;
    used.add(key);choices.push(candidate.trim());
  }
  if(!choices.length)throw Error('Already tried those answers. Choose a different response for '+round.category+'.');
  return {...decision,action:{...a,text:choices[0],gamePrompt:round.category},gameAnswers:choices.slice(1)};
}
