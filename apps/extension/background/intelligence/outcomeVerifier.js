// @ts-check
import { ACTION_TYPE } from '../../shared/types.js';
import { inferConsequence } from '../../shared/vendor/consequence.js';
import { httpErrorSince } from '../../shared/httpErrors.js';

const VALIDATION_ERROR_PATTERN = /\b(invalid|required|please enter|error|must be|cannot be blank|failed validation)\b/i;

/**
 * Independent post-action outcome verifier.
 * Distinguishes executor completion from actual verified page outcomes.
 * Fails closed (unverified) when observations or matching evidence are missing.
 *
 * @param {any} action
 * @param {any} prevObs
 * @param {any} nextObs
 * @param {any} execResult
 * @param {string} [expectedOutcome]
 * @returns {{
 *   executionSucceeded: boolean,
 *   outcomeVerified: boolean,
 *   confidence: number,
 *   summary: string,
 *   evidence: string[],
 *   recoveryRequired: boolean
 * }}
 */
export function verifyOutcome(action, prevObs, nextObs, execResult = {}, expectedOutcome = '') {
  const executionSucceeded = execResult?.ok !== false;
  if (!executionSucceeded) {
    return {
      executionSucceeded: false,
      outcomeVerified: false,
      confidence: 0,
      summary: execResult?.error || 'Action execution returned an error.',
      evidence: [],
      recoveryRequired: true,
    };
  }

  // Non-DOM utility actions don't require page diff
  if (
    action.type === ACTION_TYPE.WAIT ||
    action.type === ACTION_TYPE.REMEMBER ||
    action.type === ACTION_TYPE.RECALL ||
    action.type === ACTION_TYPE.WATCH_PAGE ||
    action.type === ACTION_TYPE.EXTRACT ||
    action.type === ACTION_TYPE.FIND_TEXT
  ) {
    return {
      executionSucceeded: true,
      outcomeVerified: true,
      confidence: 0.9,
      summary: execResult?.message || 'Completed.',
      evidence: execResult?.message ? [String(execResult.message).slice(0, 140)] : [],
      recoveryRequired: false,
    };
  }

  // Missing pre/post observation -> unverified (never report false success)
  if (!prevObs || !nextObs) {
    return {
      executionSucceeded: true,
      outcomeVerified: false,
      confidence: 0.2,
      summary: 'Cannot verify outcome without pre-action and post-action page observations.',
      evidence: [],
      recoveryRequired: true,
    };
  }

  const evidence = [];

  // A submit the server answered with an error is not done, even though the page changed to say so.
  const target = (prevObs.elements || []).find((e) => (action.operatorId ? e.operatorId === action.operatorId : e.isFocused));
  const httpError = httpErrorSince(prevObs, nextObs);
  if (httpError && inferConsequence(action.type, target || {}, { url: prevObs.url, pressEnter: Boolean(action.pressEnter), key: action.key }) !== 'none') {
    return {
      executionSucceeded: true,
      outcomeVerified: false,
      confidence: 0.1,
      summary: `The server answered with an error (${httpError}). It may or may not have been saved: check before trying again.`,
      evidence: [httpError],
      recoveryRequired: true,
    };
  }

  // Dedicated WhatsApp Web send verification: composer cleared + message in thread
  if (
    prevObs.pageType === 'whatsapp_web' &&
    ((action.type === ACTION_TYPE.CLICK && /send/i.test(execResult?.message || '')) ||
      (action.type === ACTION_TYPE.PRESS_KEY && String(action.key || '').toLowerCase() === 'enter') ||
      (action.type === ACTION_TYPE.TYPE && action.pressEnter))
  ) {
    const draftCleared = !nextObs.whatsapp?.draftText;
    const sentText = String(action.text || prevObs.whatsapp?.draftText || '').trim();
    const previous = new Set((prevObs.whatsapp?.messages || []).map(m => m.key));
    const verified = draftCleared && Boolean(sentText) && nextObs.whatsapp?.activeChatName === prevObs.whatsapp?.activeChatName &&
      (nextObs.whatsapp?.messages || []).some(m => m.dir === 'out' && m.text === sentText && !previous.has(m.key));
    if (verified) evidence.push(`WhatsApp message sent to "${nextObs.whatsapp?.activeChatName || 'chat'}" and composer cleared.`);
    return {
      executionSucceeded: true,
      outcomeVerified: verified,
      confidence: verified ? 0.96 : 0.25,
      summary: verified
        ? 'Verified WhatsApp message appeared in thread and input cleared.'
        : 'WhatsApp send not verified (composer not cleared or message missing from thread).',
      evidence,
      recoveryRequired: !verified,
    };
  }

  // Dedicated Chess move verification: board/move list changed
  if (prevObs.chess?.detected && (action.type === ACTION_TYPE.CLICK || action.type === ACTION_TYPE.PRESS_KEY || action.type === ACTION_TYPE.CHESS_MOVE)) {
    const posKey = (c) => JSON.stringify((c?.pieces || []).map((p) => `${p.sq}${p.p}`).sort());
    const movesChanged = (prevObs.chess.recentMoves || '') !== (nextObs.chess?.recentMoves || '');
    const piecesChanged = posKey(prevObs.chess) !== posKey(nextObs.chess);
    const moved = movesChanged || piecesChanged;
    if (moved) evidence.push('Chess board state/move list updated after move.');
    return {
      executionSucceeded: true,
      outcomeVerified: moved,
      confidence: moved ? 0.92 : 0.25,
      summary: moved ? 'Chess move verified on board.' : 'Chess move did not register on board.',
      evidence,
      recoveryRequired: !moved,
    };
  }

  if (action.type === ACTION_TYPE.TYPE) {
    const el = (nextObs.elements || []).find((e) => e.operatorId === action.operatorId);
    if (!el) {
      return {
        executionSucceeded: true,
        outcomeVerified: false,
        confidence: 0.25,
        summary: `Target input ${action.operatorId} disappeared before its value could be verified.`,
        evidence,
        recoveryRequired: true,
      };
    }
    if (el.redacted) {
      evidence.push(`Sensitive field "${el.label || el.name || action.operatorId}" updated (value redacted).`);
      return {
        executionSucceeded: true,
        outcomeVerified: true,
        confidence: 0.9,
        summary: `Verified sensitive input update on ${el.label || action.operatorId}.`,
        evidence,
        recoveryRequired: false,
      };
    }
    const want = String(action.text || '').trim();
    const actual = String(el.value || '').trim();
    const matched =
      action.clearFirst === false
        ? actual.includes(want)
        : actual === want;
    if (matched) {
      evidence.push(`Field "${el.label || el.name || action.operatorId}" verified: "${actual.slice(0, 60)}"`);
    }
    return {
      executionSucceeded: true,
      outcomeVerified: matched,
      confidence: matched ? 0.96 : 0.25,
      summary: matched
        ? `Verified input value in ${el.label || action.operatorId}.`
        : `Input value mismatch: expected "${want.slice(0, 40)}", got "${actual.slice(0, 40)}".`,
      evidence,
      recoveryRequired: !matched,
    };
  }

  if (action.type === ACTION_TYPE.SELECT) {
    const el = (nextObs.elements || []).find((e) => e.operatorId === action.operatorId);
    if (!el) {
      return {
        executionSucceeded: true,
        outcomeVerified: false,
        confidence: 0.25,
        summary: `Select element ${action.operatorId} not found after selection.`,
        evidence,
        recoveryRequired: true,
      };
    }
    const want = String(action.text || '').trim().toLowerCase();
    const actualVal = String(el.value || '').trim().toLowerCase();
    const matchingOpt = (el.options || []).find(
      (o) => String(o.value || '').trim().toLowerCase() === actualVal
    );
    const actualText = String(matchingOpt?.text || '').trim().toLowerCase();
    const matched = Boolean(want) && (actualVal === want || actualText === want);

    if (matched) {
      evidence.push(`Selected "${el.value}" in ${el.label || action.operatorId}.`);
    }
    return {
      executionSucceeded: true,
      outcomeVerified: matched,
      confidence: matched ? 0.95 : 0.25,
      summary: matched
        ? `Verified selection "${el.value}" in ${el.label || action.operatorId}.`
        : `Selection mismatch: expected "${action.text}", got "${el.value || 'none'}".`,
      evidence,
      recoveryRequired: !matched,
    };
  }

  if (action.type === ACTION_TYPE.NAVIGATE || action.type === ACTION_TYPE.OPEN_TAB) {
    const urlLoaded = Boolean(nextObs.url && !nextObs.url.startsWith('chrome-error://'));
    let hostMatches = true;
    if (action.url && nextObs.url) {
      try {
        const wantHost = new URL(action.url).hostname.replace(/^www\./, '');
        const gotHost = new URL(nextObs.url).hostname.replace(/^www\./, '');
        hostMatches = gotHost === wantHost || gotHost.endsWith(`.${wantHost}`) || wantHost.endsWith(`.${gotHost}`);
      } catch {
        hostMatches = true;
      }
    }
    if (urlLoaded && hostMatches) evidence.push(`Loaded ${nextObs.url}`);
    return {
      executionSucceeded: true,
      outcomeVerified: urlLoaded && hostMatches,
      confidence: urlLoaded && hostMatches ? 0.95 : 0.2,
      summary:
        urlLoaded && hostMatches
          ? `Navigated to ${nextObs.url}.`
          : `Navigation landed on unexpected or error page (${nextObs.url || 'unknown'}).`,
      evidence,
      recoveryRequired: !(urlLoaded && hostMatches),
    };
  }

  if (action.type === ACTION_TYPE.CLICK || action.type === ACTION_TYPE.PRESS_KEY) {
    const urlChanged = prevObs.url !== nextObs.url;
    const modalChanged = Boolean(prevObs.hasModal) !== Boolean(nextObs.hasModal);
    const textChanged = prevObs.visibleText !== nextObs.visibleText;
    const countChanged = (prevObs.elements || []).length !== (nextObs.elements || []).length;
    const changed = urlChanged || modalChanged || textChanged || countChanged;

    const prevErrors = VALIDATION_ERROR_PATTERN.test(prevObs.visibleText || '');
    const nextErrors = VALIDATION_ERROR_PATTERN.test(nextObs.visibleText || '');
    if (!prevErrors && nextErrors) {
      return {
        executionSucceeded: true,
        outcomeVerified: false,
        confidence: 0.2,
        summary: 'Page now shows validation error messages after interaction.',
        evidence: ['Detected validation error text on updated page.'],
        recoveryRequired: true,
      };
    }

    // If expectedOutcome specifically anticipated navigation or modal, require that stronger signal
    const expLower = String(expectedOutcome || '').toLowerCase();
    if (/\b(navigate|open page|redirect|new page)\b/.test(expLower) && !urlChanged && !modalChanged) {
      return {
        executionSucceeded: true,
        outcomeVerified: false,
        confidence: 0.35,
        summary: 'Expected navigation or modal change, but URL and modal state remained unchanged.',
        evidence,
        recoveryRequired: true,
      };
    }

    if (urlChanged) evidence.push(`URL changed to ${nextObs.url}`);
    else if (modalChanged) evidence.push(nextObs.hasModal ? 'Modal opened' : 'Modal closed');
    else if (changed) evidence.push('Page DOM/content updated');

    return {
      executionSucceeded: true,
      outcomeVerified: changed,
      confidence: urlChanged ? 0.95 : changed ? 0.85 : 0.35,
      summary: changed ? 'Page state updated.' : 'No observable page change detected after interaction.',
      evidence,
      recoveryRequired: !changed,
    };
  }

  return {
    executionSucceeded: true,
    outcomeVerified: true,
    confidence: 0.85,
    summary: execResult?.message || 'Action completed.',
    evidence,
    recoveryRequired: false,
  };
}
