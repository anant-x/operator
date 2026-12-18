// The universal command center's routing: where a command goes (a question for the intelligence
// engine, a background task for a worker of the right kind, or Autopilot on the owner's screen).
// Routing is deterministic and shown to the owner before anything runs; no model call is spent on
// it, so it works while every provider is down. It weighs what the command says against what is
// around it (the tabs open in Chrome, the app in front, how the owner routed similar commands)
// with packages/routing/intent.js, the router the Chrome extension uses too. Every task created
// here passes through the daemon's authorization like any other.
import { mkdir, writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { routeCommand, learn as learnRoute } from '../../../packages/routing/intent.js';

export const ROUTES = {
  ask: 'Answer a question from what Operator knows',
  desktop: 'Autopilot on this Mac (controls the screen, keyboard and mouse)',
  browser: 'Browser agent (background tabs in your Chrome, signed in as you)',
  research: 'Research agent (web and documents, no clicks)',
  communication: 'Communication agent (drafts and sends through connected apps, with approval)',
  development: 'Development agent (code, repositories, commands)',
  api: 'Tool agent (APIs and files)',
};

/** Where the owner's routing choices are kept (daemon key-value store). */
export const LEARNED_KEY = 'routing.learned';

/**
 * @param {string} text
 * @param {{tabs?:any[], frontApp?:string, learned?:any[]}} [ctx] what is around the command
 * @returns {{route:string|null, confidence:string, reason:string, signals:any[], target:any, alternatives:string[]}}
 */
export function classify(text, ctx = {}) {
  const r = routeCommand(text, ctx);
  return { route: r.route, confidence: r.confidence, reason: r.reason, signals: r.signals.slice(0, 6), target: r.target, alternatives: r.alternatives };
}

/** Remembers the route the owner chose for a command (bounded; nothing but content words is kept). */
export async function rememberRoute(owner, text, route) {
  if (!owner || !ROUTES[route]) return;
  const cur = (await owner.call('kv.get', { key: LEARNED_KEY }).catch(() => null))?.value;
  await owner.call('kv.set', { key: LEARNED_KEY, value: learnRoute(Array.isArray(cur) ? cur : [], text, route) }).catch(() => {});
}

const MAX_ATTACH = 20 * 1024 * 1024;

/** Saves attachments (data URLs from the command window) where agents can read them. */
export async function saveAttachments(dir, list = []) {
  if (!Array.isArray(list) || !list.length) return [];
  if (list.length > 10) throw Error('Attach at most 10 files.');
  const folder = join(dir, randomUUID());
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const out = [];
  for (const a of list) {
    const m = /^data:([\w./+-]{1,100})?(;base64)?,(.*)$/s.exec(String(a?.data || ''));
    if (!m) throw Error('An attachment could not be read.');
    const bytes = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]));
    if (bytes.length > MAX_ATTACH) throw Error(`${a.name || 'An attachment'} is larger than 20 MB.`);
    const name = basename(String(a.name || 'attachment')).replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'attachment';
    const path = join(folder, name);
    await writeFile(path, bytes, { mode: 0o600 });
    out.push({ name, type: m[1] || 'application/octet-stream', size: bytes.length, path });
  }
  return out;
}

/**
 * Runs a command. `deps`: {owner (daemon client), autopilot (handler), attachmentsDir,
 * routing: () => routing context (tabs, front app, learned routes)}.
 * Returns {route, routing, task?|autopilot?|question?}.
 */
export async function submit(req, { owner, autopilot, attachmentsDir, routing = async () => ({}) }) {
  const text = String(req?.text || '').trim();
  if (!text) throw Error('Type or say what you want done.');
  if (text.length > 8000) throw Error('Keep a command under 8000 characters.');
  const around = await routing({ frontApp: req.context?.app }).catch(() => ({}));
  const suggested = classify(text, around);
  const chosen = ROUTES[req.route] ? req.route : null;
  const route = chosen || suggested.route;
  // A route the owner picked (a suggestion confirmed, or another chosen) teaches the router.
  if (chosen) await rememberRoute(owner, text, chosen);
  const files = await saveAttachments(attachmentsDir, req.attachments);
  const context = req.context && typeof req.context === 'object' ? {
    app: String(req.context.app || '').slice(0, 200) || undefined,
    window: String(req.context.window || '').slice(0, 300) || undefined,
    url: /^https?:\/\//.test(req.context.url || '') ? String(req.context.url).slice(0, 500) : undefined,
    selection: String(req.context.selection || '').slice(0, 4000) || undefined,
    references: Array.isArray(req.context.references) ? req.context.references.slice(0, 10).map((r) => String(r).slice(0, 300)) : undefined,
  } : undefined;
  const fileNote = files.length ? `\n\nAttached files (readable at these paths):\n${files.map((f) => `- ${f.path} (${f.type}, ${f.size} bytes)`).join('\n')}` : '';
  const ctxNote = context ? `\n\nContext:${context.app ? `\n- App: ${context.app}` : ''}${context.window ? `\n- Window: ${context.window}` : ''}${context.url ? `\n- Page: ${context.url}` : ''}${context.selection ? `\n- Selected text: ${context.selection}` : ''}${(context.references || []).map((r) => `\n- Reference: ${r}`).join('')}` : '';
  const routingInfo = { suggested: suggested.route, confidence: suggested.confidence, reason: chosen && chosen !== suggested.route ? 'you chose it' : suggested.reason };
  if (route === 'ask') {
    const id = randomUUID();
    await owner.call('event.publish', { type: 'intel.ask', data: { id, question: (text + ctxNote).slice(0, 2000) } });
    return { route, routing: routingInfo, question: { id } };
  }
  if (route === 'desktop') {
    if (!autopilot) throw Error('Autopilot is not available on this computer.');
    const r = await autopilot({}, { kind: 'start', goal: text + ctxNote + fileNote, ...(req.autopilot || {}) });
    return { route, routing: routingInfo, autopilot: r };
  }
  // The tab the router matched (a site named in the command that is open in Chrome): the browser
  // agent works there instead of opening another copy.
  const target = route === 'browser' && suggested.target ? suggested.target : null;
  const priority = Math.max(-100, Math.min(100, Number(req.priority) || 0));
  const deadline = Number.isFinite(Number(req.deadline)) && Number(req.deadline) > Date.now() ? Number(req.deadline) : undefined;
  let profile;
  if (req.profile != null && req.profile !== '') {
    if (route !== 'browser') throw Error('Only browser agents use a browser profile.');
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(String(req.profile))) throw Error('A profile name uses lowercase letters, digits and dashes.');
    profile = String(req.profile);
  }
  const task = await owner.call('task.create', {
    kind: route, goal: text + ctxNote + fileNote, priority, deadline, source: 'command',
    input: {
      attachments: files, context: context || null, ...(profile ? { profile } : {}),
      routing: routingInfo, ...(target ? { ...(Number.isInteger(target.tab) && !profile ? { tab: target.tab } : {}), target: { host: target.host || '', title: String(target.title || '').slice(0, 160), site: target.site || null } } : {}),
    }, tags: ['command'],
    ...(req.idempotency_key ? { idempotency_key: String(req.idempotency_key).slice(0, 100) } : {}),
  });
  return { route, routing: routingInfo, task };
}
