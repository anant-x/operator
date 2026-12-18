// What a task row says (v18.1): an accurate status for each moment of a task, from the daemon's
// record and the progress its worker reports. "In progress" never hides a retry or a wait: a
// task the core put back in the queue after a provider failure says Retrying and when; one whose
// engine is waiting for a provider in place says so with its countdown; a task waiting for the
// owner says for what. Pure, so tests and both windows share it.

const SAYS = {
  overloaded: 'is overloaded', rate_limit: 'is limiting requests', server: 'had a server error',
  timeout: 'did not answer in time', network: 'could not be reached',
};
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/**
 * @param {object} t a task from task.list / briefing
 * @param {{now?: number, time?: (ms:number)=>string}} [o]
 * @returns {{label:string, tone:string, detail:string, tab:null|{id:number,title:string,host:string}, site:string|null, retryAt:number|null, step:number|null}}
 */
export function taskStatus(t, { now = Date.now(), time = clock } = {}) {
  const p = t?.progress && typeof t.progress === 'object' ? t.progress : {};
  const tab = p.tab && Number.isInteger(p.tab.id) ? { id: p.tab.id, title: String(p.tab.title || ''), host: String(p.tab.host || ''), allowed: p.tab.allowed !== false } : null;
  const base = { tab: null, site: null, retryAt: null, step: Number.isFinite(p.step) && p.step > 0 ? p.step : null };
  const s = t?.status;
  if (s === 'completed') return { ...base, label: t.verified === true ? 'Verified' : t.verified === false ? 'Unverified' : 'Done', tone: t.verified === false ? 'wait' : 'ok', detail: t.result?.summary || '' };
  if (s === 'failed') return { ...base, label: 'Failed', tone: 'bad', detail: t.error || '' };
  if (s === 'cancelled') return { ...base, label: 'Cancelled', tone: '', detail: t.error || '' };
  if (s === 'queued' && t.error && t.not_before > now) {
    // Put back by the core after a failure that passes by itself (recovery.js): not stuck.
    return { ...base, label: 'Retrying', tone: 'wait', retryAt: t.not_before, detail: `Next try at ${time(t.not_before)}. Last attempt: ${String(t.error).slice(0, 160)}` };
  }
  if (s === 'queued' && t.not_before > now) return { ...base, label: 'Scheduled', tone: '', detail: `Starts at ${time(t.not_before)}` };
  if (s === 'queued') return { ...base, label: 'Queued', tone: '', detail: t.error ? `Starting again. Last attempt: ${String(t.error).slice(0, 160)}` : 'Waiting for a free agent' };
  if (s === 'leased') return { ...base, label: 'Starting', tone: 'gilt', detail: '' };
  if (s === 'waiting' || s === 'blocked') {
    const site = p.site || null;
    return { ...base, tab, site, label: site ? 'Needs a site' : 'Needs you', tone: 'wait', detail: t.waiting_reason || p.detail || '' };
  }
  if (s === 'running') {
    if (p.retry && Number(p.retry.next_at) > now) {
      const who = [p.retry.provider, p.retry.model].filter(Boolean).join(' ') || 'The model provider';
      return { ...base, tab, label: 'Retrying', tone: 'wait', retryAt: Number(p.retry.next_at),
        detail: `${who} ${SAYS[p.retry.kind] || 'failed'}. Trying again at ${time(Number(p.retry.next_at))} (${p.retry.attempt} of ${p.retry.of})` };
    }
    if (p.phase === 'queued') return { ...base, label: 'Queued', tone: '', detail: p.detail || 'Waiting for a free agent in Chrome' };
    if (p.phase === 'waiting_chrome') return { ...base, label: 'Waiting', tone: 'wait', detail: p.detail || 'Waiting for Chrome' };
    const step = base.step ? `Step ${base.step}: ` : '';
    return { ...base, tab, label: 'Working', tone: 'gilt', detail: `${step}${p.detail || ''}`.trim() || 'Working' };
  }
  return { ...base, label: s || 'Unknown', tone: '', detail: '' };
}
