// @ts-check
// Chrome freezes background tabs (within seconds in a collapsed tab group, and to save power). A frozen
// page runs no script, so a message to it is never answered. Operator works in background tabs and
// an approval can wait for hours, so every use of a page goes through here first.
const fail = (code, message) => Object.assign(new Error(message), { code });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wake a frozen tab by opening its collapsed group; say so when it stays frozen. */
export async function wakeTab(chrome, tabId, { timeoutMs = 5000 } = {}) {
  const end = Date.now() + timeoutMs;
  for (let opened = false; ;) {
    const t = await chrome.tabs.get(tabId);
    if (!t?.frozen) return;
    if (!opened && t.groupId > -1 && chrome.tabGroups) {
      opened = true;
      await chrome.tabGroups.update(t.groupId, { collapsed: false }).catch(() => {});
    }
    if (Date.now() > end) throw fail('tab_frozen', 'Chrome paused this tab in the background, so nothing was done. Open the tab once and try again.');
    await sleep(100);
  }
}

/** For looking at a page only: an answer, or an error when the page gives none. */
export function answered(promise, timeoutMs = 20000) {
  let timer;
  return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(fail('tab_unresponsive', 'The page did not answer.')), timeoutMs); })]).finally(() => clearTimeout(timer));
}
