// The universal command center's routing: where a command goes (a question for the intelligence
// engine, a background task for a worker of the right kind, or Autopilot on the owner's screen).
// Routing is deterministic and shown to the owner before anything runs; no model call is spent on
// it. Every task created here passes through the daemon's authorization like any other.
import { mkdir, writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';

export const ROUTES = {
  ask: 'Answer a question from what Operator knows',
  desktop: 'Autopilot on this Mac (controls the screen, keyboard and mouse)',
  browser: 'Browser agent (background tabs in your Chrome, signed in as you)',
  research: 'Research agent (web and documents, no clicks)',
  communication: 'Communication agent (drafts and sends through connected apps, with approval)',
  development: 'Development agent (code, repositories, commands)',
  api: 'Tool agent (APIs and files)',
};

const RULES = [
  ['desktop', /\b(on my (mac|screen|desktop)|click|double[- ]click|drag|scroll|open (the )?app|finder|system settings|my screen|switch to|play (a |the )?game|in (xcode|figma|photoshop|excel|word|keynote|pages|numbers))\b/i],
  ['browser', /\b(website|web ?site|web ?page|log ?in to|sign ?in to|fill (in|out)|checkout|book (a|the)|order|add to cart|browse|on (amazon|ebay|linkedin|twitter|x\.com|reddit|youtube)|https?:\/\/)\b/i],
  ['development', /\b(code|repo(sitory)?|pull request|\bpr\b|commit|bug|test suite|compile|refactor|github|stack trace|deploy)\b/i],
  ['communication', /\b(email|e-mail|reply|message|text (him|her|them)|slack|send (a|an)? ?(note|message|email)|draft)\b/i],
  ['research', /\b(research|find out|compare|look up|investigate|summari[sz]e|sources|what are the best|review of)\b/i],
  ['ask', /^(what|who|when|where|why|how|which|do i|did i|am i|is there|are there|should i)\b.*\?$/i],
];

export function classify(text) {
  const t = String(text || '').trim();
  if (!t) return { route: null, reason: 'empty' };
  for (const [route, re] of RULES) if (re.test(t)) return { route, reason: `matched "${(re.exec(t) || [''])[0].trim()}"` };
  return { route: t.endsWith('?') ? 'ask' : 'api', reason: t.endsWith('?') ? 'a question' : 'default' };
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
 * Runs a command. `deps`: {owner (daemon client), autopilot (handler) , attachmentsDir}.
 * Returns {route, task?|autopilot?|question?}.
 */
export async function submit(req, { owner, autopilot, attachmentsDir }) {
  const text = String(req?.text || '').trim();
  if (!text) throw Error('Type or say what you want done.');
  if (text.length > 8000) throw Error('Keep a command under 8000 characters.');
  const route = ROUTES[req.route] ? req.route : classify(text).route;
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
  if (route === 'ask') {
    const id = randomUUID();
    await owner.call('event.publish', { type: 'intel.ask', data: { id, question: (text + ctxNote).slice(0, 2000) } });
    return { route, question: { id } };
  }
  if (route === 'desktop') {
    if (!autopilot) throw Error('Autopilot is not available on this computer.');
    const r = await autopilot({}, { kind: 'start', goal: text + ctxNote + fileNote, ...(req.autopilot || {}) });
    return { route, autopilot: r };
  }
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
    input: { attachments: files, context: context || null, ...(profile ? { profile } : {}) }, tags: ['command'],
    ...(req.idempotency_key ? { idempotency_key: String(req.idempotency_key).slice(0, 100) } : {}),
  });
  return { route, task };
}
