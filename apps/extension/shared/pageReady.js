// @ts-check
// Waiting for a page before the engine looks at it. A tab's own "complete" is not enough to go by:
// each advert frame a page adds puts the tab back to "loading", so on many real sites it is hardly
// ever complete, and every look used to cost the whole ten-second limit. The page itself knows:
// its document has loaded and it is not being left (content/contentScript.js notes `beforeunload`).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LEFT_BY_NOW_MS = 10000; // said it was leaving this long ago and still here: a download, or a cancelled navigation

/** Runs in the page, beside the engine's content script; null when that script is not there yet. */
function pageState() {
  const at = /** @type {any} */ (globalThis).__operatorLeaving;
  return typeof at === 'number' ? { ready: document.readyState === 'complete', leaving: at ? Date.now() - at : 0 } : null;
}

async function settled(chrome, tabId) {
  const ask = chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: pageState, injectImmediately: true }).then((r) => r?.[0]?.result).catch(() => null);
  const s = await Promise.race([ask, sleep(1000)]);
  return Boolean(s?.ready && (!s.leaving || s.leaving > LEFT_BY_NOW_MS));
}

/** Resolves when the page in the tab can be read, or when the time is up. */
export async function waitForPage(chrome, tabId, { timeoutMs = 10000, pollMs = 150 } = {}) {
  for (const end = Date.now() + timeoutMs; ;) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || tab.status === 'complete') return;
    if (!tab.pendingUrl && await settled(chrome, tabId)) return;
    if (Date.now() >= end) return;
    await sleep(pollMs);
  }
}
