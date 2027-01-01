// @ts-check
// Which actions are only moves of a game. Judged by what the page shows (content/domObserver.js reads
// a Krillion page on krillion.io alone), never by the model's say-so.
const words = (el) => String(el?.text || el?.label || '').replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
export const isBegin = (el) => /^begin descent$/i.test(words(el));
export const isDescend = (el) => /^descend$/i.test(words(el));

/** An answer typed into an open round's own box, or one of the two buttons that move a dive along. */
export function isGameMove(observation, action, el) {
  const round = observation?.krillion;
  if (!round) return false;
  if (action.type === 'click') return round.mode === 'dive' && (isBegin(el) || isDescend(el));
  return Boolean(action.gamePrompt && round.accepting && round.answerId && round.answerId === action.operatorId);
}
