// Pure step helpers for the browser agent: loop detection, history compaction, human handoff,
// recurring-task intent and outcome verification. No browser or storage access.
import { verifyOutcome } from '../intelligence/outcomeVerifier.js';
import { analyzeChess } from '../../shared/chess.js';

// Actions where repeating the exact same call with no effect means the agent is stuck.
export const LOOP_TRACKED = new Set(['click', 'type', 'select', 'press_key', 'right_click', 'navigate', 'go_back', 'open_tab', 'chess_move']);
export const MAX_LIVE_STEP_RECORDS = 40; // older step records are folded into memorySummary (keeps storage small for unlimited runs)

/** Adds legal moves (always) and engine suggestions (ONLY when the opponent is a computer) to a chess page observation. */
export function enrichChess(observation) {
  try {
    const c = observation?.chess;
    if (!c?.detected || !c.pieces?.length) return;
    c.analysis = analyzeChess(c, { allowEngine: Boolean(c.vsComputerHint) });
    delete c.piecesSample;
    if (!c.vsComputerHint) c.analysis && (c.analysis.engineHelp = 'off: opponent not confirmed to be a computer');
  } catch {
    /* analysis is a bonus */
  }
}

export function actionSignature(action) {
  if (!action) return '';
  return [action.type, action.operatorId || '', action.text || action.url || action.key || action.tabId || ''].join('|');
}

export function countTrailingUnverifiedSame(stepHistory, sig) {
  let n = 0;
  for (let i = (stepHistory || []).length - 1; i >= 0; i--) {
    const r = stepHistory[i];
    if (actionSignature(r.action) === sig && r.verified === false) n++;
    else break;
  }
  return n;
}

/** Folds old step records into a rolling text summary so unlimited-length tasks never bloat storage or prompts. */
export function compactHistory(task) {
  if (!Array.isArray(task.stepHistory) || task.stepHistory.length <= MAX_LIVE_STEP_RECORDS) return;
  const overflow = task.stepHistory.length - Math.floor(MAX_LIVE_STEP_RECORDS / 2);
  const old = task.stepHistory.splice(0, overflow);
  const lines = old.map((r) => {
    const a = r.action || {};
    const target = a.text || a.url || a.operatorId || a.key || '';
    return `#${r.stepNumber} ${a.type}${target ? `(${String(target).slice(0, 40)})` : ''} ${r.verified ? 'ok' : 'FAILED'}${r.thought ? ` — ${String(r.thought).slice(0, 80)}` : ''}`;
  });
  task.memorySummary = `${task.memorySummary || ''}\n${lines.join('\n')}`.slice(-3500);
}

/** What the human has to do before the agent can continue, or null. */
export function humanHandoff(obs) {
  const login = obs?.loginRequired;
  if (login?.detected) {
    const service = login.service || 'this site';
    return { kind: 'login', short: `Waiting for you to scan the ${service} QR code`,
      message: `${service} needs you to log in. ${login.hint || 'Scan the QR code with your phone.'} I've brought the tab to the front and I'm checking every 0.5 s — I'll carry on automatically as soon as you're in.`,
      done: `Logged in to ${service}. Continuing.` };
  }
  const ch = obs?.securityChallenge;
  if (ch?.detected) {
    return { kind: 'challenge', short: `Waiting for you to finish the ${ch.type}`,
      message: `A ${ch.type} appeared. Please complete it in the tab I just brought forward — I'm checking every 0.5 s and will continue on my own once it's cleared.`,
      done: `${ch.type} cleared. Continuing.` };
  }
  return null;
}

export function createId(prefix = 'task') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function observationFingerprint(obs) {
  if (!obs) return '';
  const vals = (obs.elements || [])
    .slice(0, 40)
    .map((e) => `${e.tag}:${e.value || ''}:${e.checked ? 1 : 0}`)
    .join('|');
  return `${obs.url || ''}::${obs.title || ''}::${obs.hasModal ? 1 : 0}::${(obs.elements || []).length}::${(obs.visibleText || '').slice(0, 2000)}::${vals}`;
}

/**
 * Compares pre-action and post-action observations to verify whether the action had an effect.
 */
export function detectRecurringIntent(goal, options = {}) {
  if (options.recurring === false) {
    return { recurring: false, intervalMinutes: 1, stopOnTrigger: true };
  }
  const text = String(goal || '');
  const autoMatch = /\b(until|every\s*time|everytime|whenever|keep\s*checking|monitor|watch\s+for|alert\s+me\s+when|notify\s+me\s+when)\b/i.test(text);
  const recurring = options.recurring === true || autoMatch;
  const continuous = /\b(every\s*time|everytime|whenever)\b/i.test(text);
  const stopOnTrigger = typeof options.stopOnTrigger === 'boolean' ? options.stopOnTrigger : !continuous;
  const intervalMinutes = Math.max(1, Number(options.intervalMinutes) || 1);
  return { recurring, intervalMinutes, stopOnTrigger };
}

export function verifyActionOutcome(prevObs, nextObs, action, execResult, expectedOutcome = '') {
  const v = verifyOutcome(action, prevObs, nextObs, execResult, expectedOutcome);
  return {
    verified: v.outcomeVerified,
    note: v.summary,
    confidence: v.confidence,
    evidence: v.evidence,
    recoveryRequired: v.recoveryRequired,
  };
}
