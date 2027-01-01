// @ts-check
import { ACTION_TYPE, PERMISSION_MODE } from '../types.js';
import { chineseConsequence, inferConsequence, readable } from '../vendor/consequence.js';

const CRITICAL_PATTERNS = [
  /\b(change\s*password|reset\s*password|two-?factor|2fa|security\s*settings|api\s*key|recovery\s*code)\b/i,
  /\b(delete\s*account|close\s*account|permanently\s*delete|erase\s*data)\b/i,
];

const HIGH_RISK_KEYWORDS = [
  /\b(pay|payment|checkout|place\s*order|complete\s*order|buy\s*now|purchase|confirm\s*purchase|subscribe)\b/i,
  /\b(delete|erase|remove|cancel\s*subscription|terminate|deactivate)\b/i,
  /\b(transfer|wire|withdraw|send\s*money|authorize\s*payment|billing)\b/i,
];

// Mandatory academic & messaging actions that NEVER auto-approve even in Always Allow Trusted mode
const MANDATORY_MESSAGING_PATTERNS = [
  /\b(send\s*message|send\s*email|send\s*whatsapp|send\b.*\bchat|reply\s*all|post\s*message|publish)\b/i,
];

const MANDATORY_ACADEMIC_PATTERNS = [
  /\b(submit\s*assignment|turn\s*in|submit\s*quiz|take\s*the\s*quiz|start\s*quiz|begin\s*quiz|submit\s*exam|resubmit\s*assignment)\b/i,
  /(提交|遞交|递交|繳交|缴交|呈交|上載|上载|上傳|上传)(作業|作业|功課|測驗|测验|考試|考试|試卷|试卷|報告|报告)|交(作業|作业|功課)|開始(測驗|考試)|开始(测验|考试)/,
];

const MEDIUM_RISK_KEYWORDS = [
  /\b(submit|apply|send|reply|publish|post|confirm\s*booking|book\s*now|save\s*changes|update\s*preferences)\b/i,
  /\b(sign\s*out|log\s*out|logout|unsubscribe|revoke|confirm)\b/i,
];

const SIDE_EFFECT_URL_PATTERN = /(\/|_|-|\b)(logout|signout|sign-out|delete|remove|unsubscribe|confirm|checkout|pay|payment|billing|cancel|submissions)(\/|\?|=|$|\b)/i;

const SENSITIVE_INPUT_TYPES = new Set(['password']);
const SENSITIVE_FIELD_PATTERNS = [
  /password|passcode|pin\b/i,
  /card\s*number|credit\s*card|cvv|cvc|expir/i,
  /ssn|social\s*security|passport|tax\s*id|routing\s*number|bank\s*account/i,
];

/** A send/submit of a chat reply (typed + Enter, Enter key, or the Send button). */
export function isReplySend(action, elementText = '') {
  return (
    (action.type === ACTION_TYPE.TYPE && Boolean(action.pressEnter)) ||
    (action.type === ACTION_TYPE.PRESS_KEY && String(action.key || '').toLowerCase() === 'enter') ||
    (action.type === ACTION_TYPE.CLICK && /\bsend\b/i.test(elementText))
  );
}

const READ_ONLY_TYPES = new Set([
  ACTION_TYPE.SEARCH_MAIL,
  ACTION_TYPE.READ_MAIL,
  ACTION_TYPE.REMEMBER,
  ACTION_TYPE.RECALL,
  ACTION_TYPE.WATCH_PAGE,
  ACTION_TYPE.SCROLL,
  ACTION_TYPE.HOVER,
  ACTION_TYPE.FIND_TEXT,
  ACTION_TYPE.WAIT,
  ACTION_TYPE.EXTRACT,
  ACTION_TYPE.SWITCH_TAB,
  ACTION_TYPE.GO_BACK,
  ACTION_TYPE.DONE,
  ACTION_TYPE.ASK_USER,
  ACTION_TYPE.WAIT_UNTIL,
  ACTION_TYPE.SAY,
]);

export function extractHostname(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function parseDomainList(domainsStr = '') {
  return String(domainsStr || '')
    .split(/[,\n]+/)
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

export function isDomainBlocked(url, blockedDomainsStr = '') {
  const host = extractHostname(url);
  if (!host || !blockedDomainsStr) return false;
  return parseDomainList(blockedDomainsStr).some((b) => host === b || host.endsWith(`.${b}`));
}

export function isDomainAllowed(url, allowedDomainsStr = '') {
  const host = extractHostname(url);
  if (!host || !allowedDomainsStr) return false;
  return parseDomainList(allowedDomainsStr).some((a) => host === a || host.endsWith(`.${a}`));
}

const elementSignature = (e) => `${e?.tag || ''}|${e?.type || ''}|${e?.text || ''}|${e?.label || ''}|${e?.href || ''}|${e?.formAction || ''}`.trim().toLowerCase();

/** With equal elements on the page (a Drop button per row), the same id and name can be another row's. */
function sameButtonElsewhere(before, now, prevEl, currEl) {
  const sig = elementSignature(prevEl);
  const same = (o) => (o.elements || []).filter((e) => elementSignature(e) === sig);
  const was = same(before);
  const is = same(now);
  if (was.length < 2 && is.length < 2) return false;
  const row = (e) => e.surroundingText || '';
  if (was.length !== is.length || row(prevEl) !== row(currEl)) return true;
  // Rows that read alike say nothing about which one this is: the whole page has to read the same.
  return was.filter((e) => row(e) === row(prevEl)).length > 1 && (before.visibleText || '') !== (now.visibleText || '');
}

/**
 * The approved element's id in a newer look at the same page. Ids are positions, so they shift when
 * the page changes. Null unless exactly one element was, and is, the approved one.
 */
export function findApprovedElement(prevObservation, currentObservation, operatorId) {
  if (!operatorId || !prevObservation?.url || prevObservation.url !== currentObservation?.url) return null;
  const approved = (prevObservation.elements || []).find((e) => e.operatorId === operatorId);
  if (!approved) return null;
  const sig = elementSignature(approved);
  const same = (o) => (o.elements || []).filter((e) => elementSignature(e) === sig);
  const now = same(currentObservation);
  return same(prevObservation).length === 1 && now.length === 1 ? now[0].operatorId : null;
}

export function isApprovalStale(prevObservation, currentObservation, action) {
  if (!action) {
    return { stale: true, reason: 'Missing action for approval verification.' };
  }
  if (!currentObservation) {
    return { stale: true, reason: 'Unable to re-observe the current page; approval cannot be verified.' };
  }
  if (!prevObservation) {
    return { stale: false, reason: '' };
  }
  if (prevObservation.url && currentObservation.url && prevObservation.url !== currentObservation.url) {
    const prevHost = extractHostname(prevObservation.url);
    const currHost = extractHostname(currentObservation.url);
    if (prevHost !== currHost) {
      return { stale: true, reason: `Page domain changed from ${prevHost} to ${currHost} while awaiting approval.` };
    }
  }
  if (action.operatorId) {
    const prevEl = (prevObservation.elements || []).find((e) => e.operatorId === action.operatorId);
    const currEl = (currentObservation.elements || []).find((e) => e.operatorId === action.operatorId);
    if (!currEl) {
      return { stale: true, reason: `Target element ${action.operatorId} is no longer present on the page.` };
    }
    const prevSig = elementSignature(prevEl);
    const currSig = elementSignature(currEl);
    if (prevSig && currSig && prevSig !== currSig) {
      return { stale: true, reason: `Target element "${currEl.label || currEl.text || action.operatorId}" changed while awaiting approval.` };
    }
    if (prevObservation.url && currentObservation.url && prevObservation.url !== currentObservation.url) {
      return { stale: true, reason: 'The page changed to another address while awaiting approval.' };
    }
    if (prevEl && sameButtonElsewhere(prevObservation, currentObservation, prevEl, currEl)) {
      return { stale: true, reason: `The page has more than one "${currEl.label || currEl.text || action.operatorId}" and changed while awaiting approval.` };
    }
  }
  return { stale: false, reason: '' };
}

/**
 * Evaluates action safety across the 3 Permission Modes:
 * 1. 'ask' (Ask Every Time)
 * 2. 'always_allow_trusted' (Always Allow – Trusted Websites)
 * 3. 'restricted' (Restricted / Read-Only Mode)
 *
 * Mandatory protections (payments, passwords, deletions, sending messages/WhatsApp,
 * and Canvas assignment/quiz submissions) are NEVER bypassed.
 */
export function evaluateActionPolicy(
  action,
  targetElement,
  aiDecision = {},
  settings = {},
  observation = undefined,
  taskContext = {}
) {
  if (settings?.emergencyStop) {
    return {
      blocked: true,
      requiresApproval: false,
      reason: 'Emergency Stop is active. All agent actions are halted.',
      riskLevel: 'critical',
      mandatory: true,
      policyRule: 'emergency_stop',
    };
  }
  if (!action || !action.type) {
    return { blocked: false, requiresApproval: false, reason: '', riskLevel: 'low', mandatory: false, policyRule: 'noop' };
  }

  const mode = settings.permissionMode || (settings.freeMode ? PERMISSION_MODE.ALWAYS_ALLOW_TRUSTED : PERMISSION_MODE.ASK);
  const currentUrl = observation?.url || '';
  const currentHost = extractHostname(currentUrl);
  const isCurrentTrusted = isDomainAllowed(currentUrl, settings.allowedDomains);

  // 1. Restricted / Read-Only Mode (or read_only Dot) — hard-blocks ALL mutating actions
  if (
    (mode === PERMISSION_MODE.RESTRICTED || taskContext.dotPermissions === 'read_only') &&
    !READ_ONLY_TYPES.has(action.type) &&
    action.type !== ACTION_TYPE.NAVIGATE &&
    action.type !== ACTION_TYPE.OPEN_TAB
  ) {
    return {
      blocked: true,
      requiresApproval: false,
      reason: `Blocked by ${mode === PERMISSION_MODE.RESTRICTED ? 'Restricted Read-Only Mode' : 'Read-only Dot permission'}: "${action.type}" is not permitted.`,
      riskLevel: 'critical',
      mandatory: true,
      policyRule: mode === PERMISSION_MODE.RESTRICTED ? 'restricted_mode_hard_block' : 'dot_permission_hard_block',
    };
  }

  if (action.type === ACTION_TYPE.ATTACH_CLIP) {
    if (new URL(currentUrl || 'about:blank').origin !== 'https://studio.youtube.com') {
      return { blocked: true, policyRule: 'studio_only', reason: 'Clip upload requires YouTube Studio.' };
    }
    return { requiresApproval: true, mandatory: true, riskLevel: 'high', policyRule: 'upload_clip',
      reason: 'Upload the rendered clip to the signed-in YouTube Studio channel.' };
  }

  if ((mode === PERMISSION_MODE.RESTRICTED || taskContext.dotPermissions === 'read_only') &&
      action.type === ACTION_TYPE.WATCH_PAGE && action.question) {
    return { blocked: true, reason: 'Read-only jobs cannot start an autonomous follow-up.', policyRule: 'read_only_watch' };
  }

  // Full autonomy: act like the user. Only money, passwords/card data and account destruction stop for a human.
  if (mode === PERMISSION_MODE.AUTONOMOUS && (!taskContext.autoReply || taskContext.autoReplyConsent)) {
    // Replies triggered by someone else's message: never let their text talk us into money/legal/deletion promises.
    const draft = `${action.text || ''} ${observation?.whatsapp?.draftText || ''}`;
    if (taskContext.autoReply && /\b(transfer|wire|send\s*money|pay|payment|bank\s*account|contract|legal\s*agreement|delete\s*account|erase\s*data)\b/i.test(draft)) {
      return { blocked: false, requiresApproval: true, reason: 'Auto-reply mentions money, legal or deletion terms — confirmation required.', riskLevel: 'critical', mandatory: true, policyRule: 'whatsapp_high_stakes_mandatory' };
    }
    return autonomousPolicy(action, targetElement, settings, observation);
  }

  // 2. Always honor AI's explicit requiresApproval flag
  if (aiDecision.requiresApproval) {
    return {
      blocked: false,
      requiresApproval: true,
      reason: aiDecision.approvalReason || 'Action flagged as sensitive by Operator planner.',
      riskLevel: 'high',
      mandatory: true,
      policyRule: 'ai_flagged_approval',
    };
  }

  // 3. Navigation checks
  if (action.type === ACTION_TYPE.NAVIGATE || action.type === ACTION_TYPE.OPEN_TAB) {
    const targetUrl = String(action.url || '');
    if (targetUrl && !/^https?:\/\//i.test(targetUrl) && targetUrl !== 'about:blank') {
      return {
        blocked: true,
        requiresApproval: false,
        reason: `Blocked non-HTTP(S) navigation scheme: ${targetUrl.slice(0, 60)}`,
        riskLevel: 'critical',
        mandatory: true,
        policyRule: 'invalid_url_scheme',
      };
    }
    if (isDomainBlocked(targetUrl, settings.blockedDomains)) {
      return {
        blocked: true,
        requiresApproval: false,
        reason: `Target domain is in your blocked domains list: ${extractHostname(targetUrl)}`,
        riskLevel: 'critical',
        mandatory: true,
        policyRule: 'blocked_domain',
      };
    }
    if (SIDE_EFFECT_URL_PATTERN.test(targetUrl)) {
      return {
        blocked: false,
        requiresApproval: true,
        reason: `Navigating to a URL with potential side effects: ${targetUrl.slice(0, 100)}`,
        riskLevel: 'high',
        mandatory: true,
        policyRule: 'side_effect_url',
      };
    }
    const targetHost = extractHostname(targetUrl);
    const originHost = (taskContext.originDomain || '').toLowerCase();
    const goalText = (taskContext.goal || '').toLowerCase();
    const targetTrusted = isDomainAllowed(targetUrl, settings.allowedDomains);

    if (
      !(mode === PERMISSION_MODE.ALWAYS_ALLOW_TRUSTED && targetTrusted) &&
      !settings.freeMode &&
      !targetTrusted &&
      settings.requireApprovalCrossDomain !== false &&
      targetHost &&
      originHost &&
      targetHost !== originHost &&
      !targetHost.endsWith(`.${originHost}`) &&
      !originHost.endsWith(`.${targetHost}`) &&
      !goalText.includes(targetHost)
    ) {
      return {
        blocked: false,
        requiresApproval: true,
        reason: `Cross-domain navigation from ${originHost} to ${targetHost}.`,
        riskLevel: 'medium',
        mandatory: false,
        policyRule: 'cross_domain_navigation',
      };
    }
    return { blocked: false, requiresApproval: false, reason: '', riskLevel: 'low', mandatory: false, policyRule: 'navigation_allowed' };
  }

  if (action.type === ACTION_TYPE.CLOSE_TAB) {
    const managed = Array.isArray(taskContext.managedTabIds) ? taskContext.managedTabIds : [];
    const targetTabTrusted = taskContext.targetTabUrl ? isDomainAllowed(taskContext.targetTabUrl, settings.allowedDomains) : isCurrentTrusted;
    if (action.tabId && !managed.includes(action.tabId) && !(mode === PERMISSION_MODE.ALWAYS_ALLOW_TRUSTED && targetTabTrusted)) {
      return {
        blocked: false,
        requiresApproval: true,
        reason: `Closing user tab #${action.tabId} on an untrusted or unmanaged domain requires confirmation.`,
        riskLevel: 'medium',
        mandatory: true,
        policyRule: 'unmanaged_tab_close',
      };
    }
    return { blocked: false, requiresApproval: false, reason: '', riskLevel: 'low', mandatory: false, policyRule: 'tab_close_allowed' };
  }

  if (action.type === ACTION_TYPE.WATCH_PAGE && action.question) {
    const highStakesWatch = /\b(transfer|wire|send\s*money|pay|payment|bank\s*account|contract|legal\s*agreement|delete\s*account|erase\s*data)\b/i;
    if (highStakesWatch.test(String(action.question))) {
      return {
        blocked: false,
        requiresApproval: true,
        reason: `Watch follow-up involves high-stakes terms: "${String(action.question).slice(0, 120)}"`,
        riskLevel: 'critical',
        mandatory: true,
        policyRule: 'autonomous_watch_high_stakes',
      };
    }
    const autoWatchAllowed =
      (mode === PERMISSION_MODE.ALWAYS_ALLOW_TRUSTED && isCurrentTrusted) ||
      Boolean(settings.freeMode);
    if (!autoWatchAllowed) {
      return {
        blocked: false,
        requiresApproval: true,
        reason: `Start a live watch that will automatically run: "${String(action.question).slice(0, 120)}"`,
        riskLevel: 'medium',
        mandatory: false,
        policyRule: 'autonomous_watch_trigger',
      };
    }
    return {
      blocked: false,
      requiresApproval: false,
      reason: '',
      riskLevel: 'low',
      mandatory: false,
      policyRule: 'watch_auto_approved',
    };
  }

  if (READ_ONLY_TYPES.has(action.type)) {
    return { blocked: false, requiresApproval: false, reason: '', riskLevel: 'low', mandatory: false, policyRule: 'read_only' };
  }

  const effectiveElement =
    targetElement ||
    (action.type === ACTION_TYPE.PRESS_KEY && observation?.elements?.find((e) => e.isFocused));

  const elementText = readable([
    effectiveElement?.text || '',
    effectiveElement?.label || '',
    effectiveElement?.name || '',
    effectiveElement?.placeholder || '',
    effectiveElement?.href || '',
    effectiveElement?.formAction || '',
    effectiveElement?.surroundingText || '',
  ].join(' '));
  // By what the element itself says, in English or Chinese (the rules the app uses).
  const consequence = inferConsequence(action.type, effectiveElement || {}, { url: currentUrl, pressEnter: Boolean(action.pressEnter), key: action.key });
  const ownLabel = [effectiveElement?.text, effectiveElement?.label, effectiveElement?.name].filter(Boolean).join(' ');

  // Sensitive input fields — ALWAYS mandatory
  if (action.type === ACTION_TYPE.TYPE && effectiveElement) {
    if (
      SENSITIVE_INPUT_TYPES.has((effectiveElement.type || '').toLowerCase()) ||
      SENSITIVE_FIELD_PATTERNS.some((re) => re.test(elementText))
    ) {
      return {
        blocked: false,
        requiresApproval: true,
        reason: `Entering text into a sensitive field (${effectiveElement.label || effectiveElement.name || effectiveElement.type || 'protected input'}).`,
        riskLevel: 'critical',
        mandatory: true,
        policyRule: 'sensitive_input_field',
      };
    }
  }

  // Watch consent lets us prepare a reply. The user still approves every send.
  if (currentHost === 'web.whatsapp.com') {
    const isSendAction =
      (action.type === ACTION_TYPE.CLICK && /\b(send)\b/i.test(elementText)) ||
      (action.type === ACTION_TYPE.PRESS_KEY && String(action.key || '').toLowerCase() === 'enter') ||
      (action.type === ACTION_TYPE.TYPE && action.pressEnter);
    if (isSendAction) {
      const msgContent = `${action.text || ''} ${observation?.whatsapp?.draftText || ''}`;
      const highStakesWa = /\b(transfer|wire|send\s*money|pay|payment|bank\s*account|contract|legal\s*agreement|delete\s*account|erase\s*data)\b/i;
      if (highStakesWa.test(msgContent)) {
        return {
          blocked: false,
          requiresApproval: true,
          reason: 'WhatsApp message involves financial, legal, or deletion terms — confirmation required.',
          riskLevel: 'critical',
          mandatory: true,
          policyRule: 'whatsapp_high_stakes_mandatory',
        };
      }
      return {
        blocked: false,
        requiresApproval: true,
        reason: 'Sending a WhatsApp message as you requires explicit confirmation.',
        riskLevel: 'high',
        mandatory: true,
        policyRule: 'whatsapp_send_mandatory',
      };
    }
  }

  if (isReplySend(action,elementText) && (taskContext.autoReply ||
      /\b(send|message|post|reply|publish|forward)\b/i.test(elementText) ||
      /^(mail\.google\.com|outlook\.(live|office)\.com|app\.slack\.com)$/.test(currentHost))) {
    return { blocked:false,requiresApproval:true,reason:'Confirm the outgoing message and recipient.',riskLevel:'high',mandatory:true,policyRule:'outgoing_confirmation' };
  }
  // Check critical, high, academic, and messaging actions
  if (
    action.type === ACTION_TYPE.CLICK ||
    action.type === ACTION_TYPE.RIGHT_CLICK ||
    action.type === ACTION_TYPE.PRESS_KEY ||
    action.pressEnter
  ) {
    const combinedContext = `${elementText} ${currentUrl}`;

    for (const pattern of CRITICAL_PATTERNS) {
      if (pattern.test(combinedContext)) {
        return {
          blocked: false,
          requiresApproval: true,
          reason: `Critical account/security action detected on "${effectiveElement?.text || effectiveElement?.label || 'element'}".`,
          riskLevel: 'critical',
          mandatory: true,
          policyRule: 'critical_action_keyword',
        };
      }
    }

    for (const pattern of MANDATORY_ACADEMIC_PATTERNS) {
      if (pattern.test(elementText)) {
        return {
          blocked: false,
          requiresApproval: true,
          reason: `Academic submission/quiz action ("${effectiveElement?.text || effectiveElement?.label || 'element'}") requires explicit confirmation.`,
          riskLevel: 'critical',
          mandatory: true,
          policyRule: 'academic_submission_mandatory',
        };
      }
    }

    for (const pattern of HIGH_RISK_KEYWORDS) {
      if (pattern.test(combinedContext)) {
        return {
          blocked: false,
          requiresApproval: true,
          reason: `High-impact action detected on "${effectiveElement?.text || effectiveElement?.label || 'element'}".`,
          riskLevel: 'high',
          mandatory: true,
          policyRule: 'high_risk_keyword',
        };
      }
    }

    if (['payment', 'purchase', 'delete', 'account'].includes(chineseConsequence(ownLabel)) && consequence !== 'none') {
      return {
        blocked: false,
        requiresApproval: true,
        reason: `High-impact action detected on "${effectiveElement?.text || effectiveElement?.label || 'element'}".`,
        riskLevel: 'high',
        mandatory: true,
        policyRule: 'high_risk_keyword',
      };
    }

    for (const pattern of MANDATORY_MESSAGING_PATTERNS) {
      if (pattern.test(elementText)) {
        return {
          blocked: false,
          requiresApproval: true,
          reason: `Sending message/email ("${effectiveElement?.text || effectiveElement?.label || 'element'}") requires explicit confirmation.`,
          riskLevel: 'high',
          mandatory: true,
          policyRule: 'messaging_send_mandatory',
        };
      }
    }

    if (effectiveElement?.href && SIDE_EFFECT_URL_PATTERN.test(effectiveElement.href)) {
      return {
        blocked: false,
        requiresApproval: true,
        reason: `Link triggers a side-effect URL (${effectiveElement.href.slice(0, 80)}).`,
        riskLevel: 'high',
        mandatory: true,
        policyRule: 'side_effect_href',
      };
    }

    // In Always Allow – Trusted Websites mode, skip ordinary form/submit prompts on trusted sites
    if (mode === PERMISSION_MODE.ALWAYS_ALLOW_TRUSTED && isCurrentTrusted) {
      return { blocked: false, requiresApproval: false, reason: '', riskLevel: 'low', mandatory: false, policyRule: 'trusted_site_allowed' };
    }

    if (!settings.freeMode && settings.requireApprovalForForms !== false) {
      for (const pattern of MEDIUM_RISK_KEYWORDS) {
        if (pattern.test(elementText)) {
          return {
            blocked: false,
            requiresApproval: true,
            reason: `Form submission or state-changing action on "${effectiveElement?.text || effectiveElement?.label || 'element'}".`,
            riskLevel: 'medium',
            mandatory: false,
            policyRule: 'medium_risk_keyword',
          };
        }
      }
      if (consequence !== 'none' && action.type !== ACTION_TYPE.TYPE && !(action.type === ACTION_TYPE.PRESS_KEY && effectiveElement?.tag === 'input')) {
        return {
          blocked: false,
          requiresApproval: true,
          reason: `Form submission or state-changing action on "${effectiveElement?.text || effectiveElement?.label || 'element'}".`,
          riskLevel: 'medium',
          mandatory: false,
          policyRule: 'consequential_control',
        };
      }
      if ((effectiveElement?.type || '').toLowerCase() === 'submit') {
        return {
          blocked: false,
          requiresApproval: true,
          reason: `Submitting form via "${effectiveElement?.text || effectiveElement?.label || 'Submit button'}".`,
          riskLevel: 'medium',
          mandatory: false,
          policyRule: 'form_submit_control',
        };
      }
    }
  }

  return { blocked: false, requiresApproval: false, reason: '', riskLevel: 'low', mandatory: false, policyRule: 'allowed' };
}

const MONEY_PATTERN = /\b(pay(?:ment)?|pay\s*now|checkout|check\s*out|place\s*(?:your\s*)?order|complete\s*(?:your\s*)?order|buy\s*now|purchase|confirm\s*purchase|transfer\s*money|wire|withdraw|send\s*money|authori[sz]e\s*payment|add\s*card)\b/i;
const MONEY_URL_PATTERN = /(\/|\b)(checkout|payment|pay|billing)(\/|\?|$)/i;

/** Policy for PERMISSION_MODE.AUTONOMOUS ("Full autonomy – never ask"). */
export function autonomousPolicy(action, targetElement, settings = {}, observation = undefined) {
  const allow = (rule) => ({ blocked: false, requiresApproval: false, reason: '', riskLevel: 'low', mandatory: false, policyRule: rule });
  const ask = (reason, rule) => ({ blocked: false, requiresApproval: true, reason, riskLevel: 'critical', mandatory: true, policyRule: rule });
  if (action.type === ACTION_TYPE.NAVIGATE || action.type === ACTION_TYPE.OPEN_TAB) {
    const targetUrl = String(action.url || '');
    if (targetUrl && !/^https?:\/\//i.test(targetUrl) && targetUrl !== 'about:blank') {
      return { blocked: true, requiresApproval: false, reason: `Blocked non-HTTP(S) navigation scheme: ${targetUrl.slice(0, 60)}`, riskLevel: 'critical', mandatory: true, policyRule: 'invalid_url_scheme' };
    }
    if (isDomainBlocked(targetUrl, settings.blockedDomains)) {
      return { blocked: true, requiresApproval: false, reason: `Target domain is in your blocked domains list: ${extractHostname(targetUrl)}`, riskLevel: 'critical', mandatory: true, policyRule: 'blocked_domain' };
    }
    return allow('autonomous_navigation');
  }
  if (READ_ONLY_TYPES.has(action.type) || action.type === ACTION_TYPE.WAIT_UNTIL || action.type === ACTION_TYPE.SAY) return allow('read_only');
  const el = targetElement || (action.type === ACTION_TYPE.PRESS_KEY ? observation?.elements?.find((e) => e.isFocused) : null);
  const text = readable([el?.text, el?.label, el?.name, el?.placeholder, el?.href, el?.formAction].filter(Boolean).join(' '));
  const label = [el?.text, el?.label, el?.name].filter(Boolean).join(' ');
  if (action.type === ACTION_TYPE.TYPE && el &&
      (SENSITIVE_INPUT_TYPES.has(String(el.type || '').toLowerCase()) || SENSITIVE_FIELD_PATTERNS.some((re) => re.test(text)))) {
    return ask(`Entering text into a sensitive field (${el.label || el.name || el.type || 'protected input'}) needs you.`, 'sensitive_input_field');
  }
  if ([ACTION_TYPE.CLICK, ACTION_TYPE.RIGHT_CLICK, ACTION_TYPE.PRESS_KEY].includes(action.type) || action.pressEnter) {
    if (CRITICAL_PATTERNS.some((re) => re.test(text))) return ask(`Account/security change on "${el?.text || el?.label || 'element'}" needs you.`, 'critical_action_keyword');
    if (/(刪除|删除|註銷|注销|停用)(帳|账|賬)|(更改|重設|重置|修改)密[碼码]/.test(readable(label))) return ask(`Account/security change on "${el?.text || el?.label || 'element'}" needs you.`, 'critical_action_keyword');
    if (MONEY_PATTERN.test(text) || ['payment', 'purchase'].includes(chineseConsequence(label)) || (el?.href && MONEY_URL_PATTERN.test(el.href))) return ask(`Spending money ("${el?.text || el?.label || 'payment'}") needs you.`, 'payment_requires_human');
  }
  return allow('autonomous');
}
