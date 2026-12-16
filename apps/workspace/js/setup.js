// The setup checklist at the top of Overview: the few things Operator needs once (installed in
// Applications, its background service running, one AI provider that works, Chrome connected).
// Each item is read from the same state Health and Connections use; nothing is assumed done. The
// list disappears when the required items are done, and comes back if one breaks.
import { el, fill, btn } from './ui.js';

const PLACE = new Set(['translocated', 'disk_image', 'not_canonical', 'not_in_applications', 'newer_than_installed']);

/** The provider that is ready to answer, or the reason none is (from providers.status). */
export function providerReady(st) {
  const list = st?.providers || [];
  const ready = list.find((p) => p.enabled && (p.key === 'configured' || p.key === 'not_needed') && p.authenticated !== 'failed' && !p.problem);
  if (ready) return { ok: true, label: ready.label, model: ready.model?.id || null };
  const tried = list.find((p) => p.key === 'configured' && p.problem) || list.find((p) => p.enabled && p.problem && p.problem.kind !== 'no_key');
  return { ok: false, problem: tried ? `${tried.label}: ${tried.problem.what}` : null };
}

/** The checklist items from real state. Unknown facts stay unknown (not done, not failed). */
export async function readSetup(ctx) {
  const [install, core, providers, chrome] = await Promise.all([
    ctx.rpc('install.status').catch(() => null),
    ctx.core('health').catch(() => null),
    ctx.rpc('providers.status').catch(() => null),
    ctx.rpc('chrome.status').catch(() => null),
  ]);
  const items = [];
  const self = install?.self;
  if (self && self.location !== 'development') {
    const p = (install.problems || []).find((x) => PLACE.has(x.id));
    items.push({ id: 'install', required: true, done: !p, title: 'Operator is in Applications',
      sub: p ? p.summary : `Running from ${self.path}`, action: p ? ['Open Health', () => ctx.navigate('health')] : null });
  }
  items.push({ id: 'core', required: true, done: Boolean(core), title: 'Its background service is running',
    sub: core ? `operatord ${core.version}` : 'Operator cannot reach its background service.', action: core ? null : ['Open Health', () => ctx.navigate('health')] });
  const pr = providerReady(providers);
  items.push({ id: 'provider', required: true, done: pr.ok, unknown: !providers, title: 'An AI provider is ready',
    sub: pr.ok ? `${pr.label}${pr.model ? `, ${pr.model}` : ''}` : providers ? pr.problem || 'Add an API key for Anthropic, OpenAI, Gemini or another provider.' : 'Provider status is not available.',
    action: pr.ok ? null : ['Set up a provider', () => ctx.navigate('connections', { action: 'providers', force: true })] });
  items.push({ id: 'chrome', required: true, done: Boolean(chrome?.connected), unknown: !chrome, title: 'Chrome is connected',
    sub: chrome?.connected ? 'Agents work in your own Chrome, on sites you allow.' : chrome?.what || 'Connect your everyday Chrome once.',
    action: chrome?.connected ? null : [chrome?.installed ? 'Repair Chrome Connection' : 'Connect Chrome', () => ctx.navigate('connections', { action: chrome?.installed ? 'repair-chrome' : 'connect-chrome', force: true })] });
  if (chrome?.connected) {
    const n = Object.keys(chrome.sites || {}).length;
    items.push({ id: 'site', required: false, done: n > 0, title: 'At least one site allowed', sub: n ? `${n} allowed` : 'Optional. Allow the sites agents may use, such as your Canvas or WhatsApp Web.',
      action: n ? null : ['Allow a site', () => ctx.navigate('connections', { action: 'sites', force: true })] });
  }
  return items;
}

/** Renders the checklist into `box`, or empties it when every required item is done. */
export async function renderSetup(box, ctx) {
  const items = await readSetup(ctx);
  const left = items.filter((i) => i.required && !i.done);
  if (!left.length) { fill(box); return { complete: true, items }; }
  const done = items.filter((i) => i.done).length;
  fill(box, el('section', { class: 'setup', 'aria-label': 'Set up Operator' },
    el('header', {}, el('h2', {}, 'Set up Operator'), el('span', { class: 'muted' }, `${done} of ${items.length} done`)),
    el('ol', {}, items.map((i) => el('li', { class: i.done ? 'done' : '', dataset: { item: i.id } },
      el('span', { class: 'mark', 'aria-hidden': 'true' }, i.done ? '✓' : ''),
      el('div', { class: 'title' }, el('b', {}, i.title, i.done ? el('span', { class: 'sr-only' }, ' (done)') : null), el('span', {}, i.sub)),
      i.action ? btn(i.action[0], i.action[1], left[0] === i ? 'primary small' : 'small') : el('span'))))));
  return { complete: false, items };
}
