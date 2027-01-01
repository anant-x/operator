// Read-only view of embedded iframes (LMS players, embedded forms, docs). The content script stays
// top-frame only so element ids and message replies are never ambiguous; frames are read with
// chrome.scripting.executeScript({ allFrames: true }) and shown to the model as text.

import { answered } from './frozenTab.js';

export const MAX_FRAMES = 5;
export const MAX_FRAME_TEXT = 2000;

// Never read or describe human-verification widgets, payment fields or sign-in frames.
const SKIP_FRAME = /(recaptcha|hcaptcha|turnstile|captcha|challenges\.cloudflare|arkoselabs|funcaptcha|js\.stripe\.com|checkout|payment|braintree|adyen|paypal\.com\/sdk|accounts\.google\.com|login\.|signin|auth\.)/i;

/** Runs inside each frame. Must be self-contained: it is serialized by chrome.scripting. */
export function frameSnapshot() {
  const text = (document.body?.innerText || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const fields = [...document.querySelectorAll('input:not([type=hidden]):not([type=password]),textarea,select,button,a[href]')]
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
    .slice(0, 30)
    .map((el) => (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.innerText || el.getAttribute('placeholder') || el.name || '').trim().slice(0, 60))
    .filter(Boolean);
  return { url: location.href, title: document.title || '', text: text.slice(0, 4000), controls: [...new Set(fields)] };
}

/** Picks the child frames worth showing: not the top frame, not blank, not a captcha/payment/sign-in frame. */
export function pickFrames(results, { max = MAX_FRAMES, maxText = MAX_FRAME_TEXT } = {}) {
  const out = [];
  for (const r of results || []) {
    if (!r || r.frameId === 0 || !r.result) continue;
    const { url = '', title = '', text = '', controls = [] } = r.result;
    if (!/^https?:/i.test(url) || SKIP_FRAME.test(url)) continue;
    if (!text.trim() && !controls.length) continue;
    out.push({
      url: String(url).slice(0, 300),
      title: String(title).slice(0, 160),
      text: String(text).slice(0, maxText),
      controls: controls.slice(0, 20).map((c) => String(c).slice(0, 60)),
    });
    if (out.length >= max) break;
  }
  return out;
}

/**
 * The child frames of a page that can be read now. Chrome answers only when every frame has loaded,
 * so one advert that never does would hold up the task for good: after a moment, the frames are read
 * as they are, and one that still gives nothing is left out.
 */
export async function readFrames(chrome, tabId, { waitMs = 800, nowMs = 500 } = {}) {
  const ask = (ms, now) => answered(chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: frameSnapshot, ...now }), ms);
  try {
    return pickFrames(await ask(waitMs, {}).catch((e) => { if (e?.code !== 'tab_unresponsive') throw e; return ask(nowMs, { injectImmediately: true }); }));
  } catch { return []; }
}
