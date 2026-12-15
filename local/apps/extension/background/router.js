// @ts-check
// Decides, from the user's own words, whether a request is a one-off task or should run in LIVE mode.

export const MESSAGING_HOSTS = ['web.whatsapp.com', 'web.telegram.org', 'messenger.com', 'discord.com', 'app.slack.com', 'instagram.com'];

const REPLY_WORDS = /\b(repl(y|ies|ying)|respond(ing)?|answer(ing)?|talk(ing)?|chat(ting)?|convers(e|ation)|text(ing)?|message|msg|dm)\b/i;
const BEHALF = /\b(on my behalf|for me|as me|like me|instead of me|in my place|my behalf|auto[- ]?repl(y|ies)|automatically|whenever|every(time| time)?|each time|all (the )?(new )?(messages|texts)|new (messages?|texts?|dms?)|incoming|keep (talking|replying|chatting|responding)|handle (my )?(chats?|messages))\b/i;

export const LIVE_HINT = /\b(when(ever)?|as soon as|once (it|there|the|a|i)|keep (checking|watching|an eye|monitoring)|monitor|watch (for|the|this)|alert me|notify me|let me know|ping me|tell me (when|if)|every time|if it (changes|drops|comes|goes|becomes)|until)\b/i;

/** Pure heuristic: is this a request to converse/reply for the user continuously? */
export function looksLikeChatReply(goal, url = '') {
  const g = String(goal || '');
  let host = '';
  try { host = new URL(url).hostname; } catch {}
  const onMessaging = MESSAGING_HOSTS.includes(host);
  if (/\b(draft|do not send|don't send|before sending|suggest a reply)\b/i.test(g)) return false;
  if (/\b(forward|relay|then (?:e?mail|send)|(?:email|send) (?:me |their |his |her |the )?(?:reply|response))\b/i.test(g)) return false;
  if (!REPLY_WORDS.test(g)) return false;
  if (BEHALF.test(g)) return true;
  // On a chat site, "talk to him" / "reply to this" is still a conversation request.
  return onMessaging && /\b(talk|chat|repl|respond|convers)/i.test(g);
}

/** Pulls a contact name out of phrases like "reply to Aabheer" / "talk to Aabheer" / "chat with Aabheer". */
export function extractContact(goal) {
  const m = String(goal || '').match(/\b(?:to|with|from|for)\s+(?:my\s+(?:friend|bro|brother|mom|dad)\s+)?["“']?([A-Z][\p{L}'’-]{1,24}(?:\s+[A-Z][\p{L}'’-]{1,24})?)["”']?/u);
  const stop = new Set(['Me', 'My', 'WhatsApp', 'The', 'This', 'That', 'Him', 'Her', 'Them', 'Chrome', 'Google']);
  const name = m?.[1]?.trim();
  return name && !stop.has(name) ? name : '';
}

export function hasLiveHint(goal) {
  return LIVE_HINT.test(String(goal || ''));
}

/** Messages that must never be auto-answered on the user's behalf. */
export const NEEDS_HUMAN =
  /\b(otp|one[- ]?time (pass)?code|verification code|passcode|password|passwd|\bpin\b|cvv|card (number|no)|bank (account|details)|account (number|no)|ifsc|upi|iban|swift|send (me )?(some )?(money|cash|\$|rs|₹)|transfer|wire|loan|lend|borrow|(are you|r u|is this).{0,15}(a |an )?(bot|ai|robot|human|real person)|passport|aadhaar|aadhar|ssn|social security)\b/i;

export function needsHuman(texts) {
  return NEEDS_HUMAN.test((texts || []).join(' \n '));
}

/** Normalised similarity used to stop the agent sending the same thing twice. */
export function normalizeMsg(t) {
  return String(t || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isRepeat(candidate, previous = []) {
  const c = normalizeMsg(candidate);
  if (!c) return false;
  const cTok = new Set(c.split(' '));
  return previous.some((p) => {
    const n = normalizeMsg(p);
    if (!n) return false;
    if (n === c) return true;
    const nTok = new Set(n.split(' '));
    let inter = 0;
    for (const t of cTok) if (nTok.has(t)) inter++;
    const jac = inter / (cTok.size + nTok.size - inter || 1);
    return jac >= 0.85;
  });
}
