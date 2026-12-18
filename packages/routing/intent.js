// Where a command should run, decided from what it says and what is around it: the sites open
// in Chrome, the app in front, the web destinations Operator knows, and how the owner routed
// similar commands before. Shared by the app's command window and the Chrome extension (copied
// into the extension by scripts/sync-packages.js), so a sentence routes the same way in both.
//
// Pure and synchronous: no model call and no I/O, so routing still works when every provider is
// down or overloaded. Every route comes with the signals behind it, so the owner sees why. When
// the signals are weak or close, the result says so (confidence 'low') and the interface lets
// the owner choose; that choice is remembered (see learn()).

export const ROUTE_IDS = ['ask', 'desktop', 'browser', 'research', 'communication', 'development', 'api'];
// Equal evidence is settled in v18.0's rule order, so "summarize my unread email" still goes to the
// agent that can read mail rather than to research.
const PRECEDENCE = ['desktop', 'browser', 'development', 'communication', 'research', 'ask', 'api'];

/** Web destinations Operator knows by name. `host` matches open tabs; `url` opens the site. */
export const SITES = [
  { id: 'krillion', names: ['krillion'], host: 'krillion.io', url: 'https://krillion.io/', kind: 'game' },
  { id: 'puffer-party', names: ['puffer party', 'puffer parties'], host: 'krillion.io', url: 'https://krillion.io/party', kind: 'game' },
  { id: 'lichess', names: ['lichess'], host: 'lichess.org', url: 'https://lichess.org/', kind: 'game' },
  { id: 'chess', names: ['chess.com', 'chess'], host: 'chess.com', url: 'https://www.chess.com/play/computer', kind: 'game' },
  { id: 'whatsapp', names: ['whatsapp', 'whats app', 'whatsapp web'], host: 'web.whatsapp.com', url: 'https://web.whatsapp.com/', kind: 'chat' },
  { id: 'telegram', names: ['telegram web'], host: 'web.telegram.org', url: 'https://web.telegram.org/', kind: 'chat' },
  { id: 'gmail', names: ['gmail'], host: 'mail.google.com', url: 'https://mail.google.com/', kind: 'mail' },
  { id: 'youtube', names: ['youtube'], host: 'youtube.com', url: 'https://www.youtube.com/', kind: 'video' },
  { id: 'amazon', names: ['amazon'], host: 'amazon.com', url: 'https://www.amazon.com/', kind: 'shop' },
  { id: 'ebay', names: ['ebay'], host: 'ebay.com', url: 'https://www.ebay.com/', kind: 'shop' },
  { id: 'linkedin', names: ['linkedin'], host: 'linkedin.com', url: 'https://www.linkedin.com/', kind: 'social' },
  { id: 'reddit', names: ['reddit'], host: 'reddit.com', url: 'https://www.reddit.com/', kind: 'social' },
  { id: 'x', names: ['twitter', 'x.com'], host: 'x.com', url: 'https://x.com/', kind: 'social' },
  { id: 'instagram', names: ['instagram'], host: 'instagram.com', url: 'https://www.instagram.com/', kind: 'social' },
  { id: 'google-docs', names: ['google docs', 'google doc'], host: 'docs.google.com', url: 'https://docs.google.com/document/', kind: 'docs' },
  { id: 'google-sheets', names: ['google sheets', 'google sheet'], host: 'docs.google.com', url: 'https://docs.google.com/spreadsheets/', kind: 'docs' },
  { id: 'google-drive', names: ['google drive'], host: 'drive.google.com', url: 'https://drive.google.com/', kind: 'docs' },
  { id: 'canvas', names: ['canvas'], host: 'instructure.com', url: null, kind: 'course' },
  { id: 'netflix', names: ['netflix'], host: 'netflix.com', url: 'https://www.netflix.com/', kind: 'video' },
];

/** Apps people name when they mean their Mac rather than a website. */
const DESKTOP_APPS = ['xcode', 'figma', 'photoshop', 'illustrator', 'excel', 'word', 'powerpoint', 'keynote', 'pages', 'numbers',
  'finder', 'system settings', 'system preferences', 'terminal', 'preview', 'textedit', 'notes app', 'calendar app', 'mail app',
  'messages app', 'music app', 'photos app', 'logic pro', 'final cut', 'garageband', 'imovie', 'steam', 'minecraft', 'zoom app'];

// The keyword rules of v18.0 are kept, now as evidence among others rather than the whole decision.
const RULES = [
  ['desktop', /\b(on my (mac|screen|desktop|computer)|double[- ]click|drag|my screen|switch to the app|open (the )?app)\b/i, 3],
  ['browser', /\b(website|web ?site|web ?page|log ?in to|sign ?in to|fill (in|out)|checkout|add to cart|browse|in (chrome|my browser|the browser)|this (tab|page|site))\b/i, 3],
  ['development', /\b(code|repo(sitory)?|pull request|\bpr\b|commit|bug|test suite|compile|refactor|github|stack trace|deploy)\b/i, 3],
  ['communication', /\b(email|e-mail|reply to|send (a|an)? ?(note|message|email|text)|text (him|her|them)|slack|draft (a|an)? ?(email|reply|message))\b/i, 3],
  ['research', /\b(research|find out|compare|look up|investigate|summari[sz]e|sources|what are the best|review of)\b/i, 3],
];
const QUESTION = /^(what|who|when|where|why|how|which|do i|did i|am i|is there|are there|should i|can you tell)\b/i;
const GAME_WORDS = /\b(play|beat|win|high ?score|level|round|match|game)\b/i;
const WEB_VERBS = /^(open|go to|visit|search|look at|watch|listen to|log ?in|sign ?in|book|order|buy|play)\b/i;
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'then', 'into', 'onto', 'my', 'me', 'please', 'play', 'open', 'beat', 'high',
  'score', 'game', 'games', 'page', 'site', 'tab', 'tabs', 'chrome', 'google', 'com', 'www', 'new', 'home', 'about', 'blank', 'your', 'what', 'when', 'where',
  'mail', 'inbox', 'login', 'sign', 'app', 'apps', 'web', 'online', 'free', 'best', 'today', 'make', 'check', 'find', 'show', 'tell', 'give', 'have']);

const norm = (s) => String(s || '').toLowerCase().normalize('NFKC');
const words = (s) => norm(s).split(/[^\p{L}\p{N}.]+/u).map((w) => w.replace(/^\.+|\.+$/g, '')).filter(Boolean);
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const hostMatches = (host, site) => host === site || host.endsWith(`.${site}`);
const mentions = (text, name) => new RegExp(`(^|[^\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\p{L}\\p{N}]|$)`, 'iu').test(text);

/** The distinctive words of a host: "krillion" for krillion.io, "canvas" for canvas.school.edu. */
function hostWords(host) {
  const parts = host.split('.').filter(Boolean);
  if (parts.length < 2) return [];
  const label = parts.length >= 3 && /^(co|com|ac|edu|gov|org)$/.test(parts.at(-2)) ? parts.at(-3) : parts.at(-2);
  return [...new Set([label, ...parts.slice(0, -2)])].filter((w) => w && w.length >= 4 && !STOP.has(w));
}

/** Content words a command and a learned example share. */
export function tokens(text) {
  return [...new Set(words(text).filter((w) => w.length >= 3 && !STOP.has(w)))];
}

/**
 * @param {string} text the command
 * @param {{
 *   tabs?: Array<{id:number,url?:string,title?:string,origin?:string,active?:boolean}>,
 *   frontApp?: string, frontUrl?: string,
 *   learned?: Array<{tokens:string[], route:string, n?:number}>,
 *   chrome?: {connected?:boolean},
 * }} [ctx]
 * @returns {{route:string|null, confidence:'high'|'medium'|'low', reason:string, signals:Array<{route:string,weight:number,why:string}>,
 *   target:{tab?:number,url?:string,host?:string,title?:string,site?:string}|null, scores:Record<string,number>, alternatives:string[]}}
 */
export function routeCommand(text, ctx = {}) {
  const raw = String(text || '').trim();
  const empty = { route: null, confidence: 'low', reason: 'empty', signals: [], target: null, scores: {}, alternatives: [] };
  if (!raw) return empty;
  const t = norm(raw);
  const scores = Object.fromEntries(ROUTE_IDS.map((r) => [r, 0]));
  const signals = [];
  const add = (route, weight, why) => { scores[route] += weight; signals.push({ route, weight, why }); };
  let target = null;
  const setTarget = (x, strength) => { if (!target || strength > target._s) target = { ...x, _s: strength }; };

  // 1. An address in the command.
  const url = /\bhttps?:\/\/[^\s"'<>]+/i.exec(raw)?.[0];
  const domain = url ? hostOf(url) : /\b((?:[a-z0-9-]+\.)+(?:com|org|io|net|edu|app|dev|ai|co|gov|me|tv|gg|uk|in))\b/i.exec(raw)?.[1]?.toLowerCase();
  if (url || domain) { add('browser', 6, `it names a web address (${domain || hostOf(url)})`); setTarget({ url: url || `https://${domain}/`, host: domain || hostOf(url) }, 2); }

  // 2. A site that is open in Chrome right now, named in the command.
  const tabs = Array.isArray(ctx.tabs) ? ctx.tabs : [];
  const cmdWords = new Set(words(raw));
  const open = [];
  for (const tab of tabs) {
    const host = hostOf(tab.url || tab.origin || '');
    if (!host) continue;
    const site = SITES.find((s) => s.host && hostMatches(host, s.host) && s.names.some((n) => mentions(t, n)));
    const word = site ? site.names[0] : hostWords(host).find((w) => cmdWords.has(w));
    if (word) open.push({ tab, host, site, word });
  }
  if (open.length) {
    // The tab in front wins; otherwise the first one Chrome lists.
    const best = open.find((o) => o.tab.active) || open[0];
    add('browser', 6, `${best.word} is open in Chrome (${best.host})`);
    setTarget({ tab: best.tab.id, url: best.tab.url, host: best.host, title: best.tab.title, site: best.site?.id }, 3);
  }
  // "this page", "this tab", "here", with Chrome in front: the tab the owner is looking at.
  const front = norm(ctx.frontApp);
  if (/\b(this (page|tab|site|article|video|form)|on this|here)\b/i.test(raw) && (/chrome/.test(front) || (!front && tabs.some((x) => x.active)))) {
    const active = tabs.find((x) => x.active);
    add('browser', 4, 'it refers to the page in front, in Chrome');
    if (active) setTarget({ tab: active.id, url: active.url, host: hostOf(active.url || active.origin || ''), title: active.title }, 2.5);
  }

  // 3. A web destination Operator knows by name.
  const known = SITES.filter((s) => s.names.some((n) => mentions(t, n)));
  for (const s of known.slice(0, 2)) {
    add('browser', 4, `${s.names[0]} is a website${s.kind === 'game' ? ' (a browser game)' : ''}`);
    if (s.url) setTarget({ url: s.url, host: s.host, site: s.id }, 1);
    if (s.kind === 'game' && GAME_WORDS.test(raw)) add('browser', 2, 'it asks to play a game that runs in the browser');
  }

  // 4. The Mac itself.
  const app = DESKTOP_APPS.find((a) => mentions(t, a));
  if (app) add('desktop', 5, `${app} is an app on the Mac`);
  if (front && !/chrome|operator/.test(front) && mentions(t, front)) add('desktop', 3, `${ctx.frontApp} is the app in front`);
  if (/\bplay (a |the )?game\b/i.test(raw) && !known.some((s) => s.kind === 'game') && !(target && target.tab)) {
    if (front && !/chrome|safari|firefox|arc|edge|operator/.test(front)) add('desktop', 3, `a game in ${ctx.frontApp}, the app in front`);
    else add('desktop', 1, 'a game, with no browser game named or open');
  }

  // 5. The v18.0 keyword rules, as evidence.
  for (const [route, re, w] of RULES) {
    const m = re.exec(raw);
    if (m) add(route, w, `it says "${m[0].trim()}"`);
  }
  if (/\bclick\b/i.test(raw)) add(target ? 'browser' : 'desktop', 2, 'it asks to click something');

  // 6. Questions.
  if (/\?\s*$/.test(raw)) add('ask', QUESTION.test(raw) ? 3 : 2, 'it is a question');
  else if (QUESTION.test(raw) && !Object.values(scores).some((v) => v >= 3)) add('ask', 1, 'it reads like a question');

  // 7. A verb that usually means the web, when nothing else decided.
  if (WEB_VERBS.test(raw) && scores.browser === 0 && scores.desktop === 0) add('browser', 1, `it starts with "${WEB_VERBS.exec(raw)[0]}"`);

  // 8. How the owner routed similar commands before.
  const mine = tokens(raw);
  if (mine.length && Array.isArray(ctx.learned)) {
    let best = null;
    for (const e of ctx.learned) {
      if (!ROUTE_IDS.includes(e?.route) || !Array.isArray(e.tokens) || !e.tokens.length) continue;
      const shared = e.tokens.filter((w) => mine.includes(w)).length;
      const sim = shared / (mine.length + e.tokens.length - shared);
      if (sim >= 0.5 && (!best || sim > best.sim)) best = { sim, e };
    }
    if (best) add(best.e.route, 3 + Math.min(2, (best.e.n || 1) - 1), `you sent a similar command to ${best.e.route} before`);
  }

  const ranked = ROUTE_IDS.map((r) => [r, scores[r]]).sort((a, b) => b[1] - a[1] || PRECEDENCE.indexOf(a[0]) - PRECEDENCE.indexOf(b[0]));
  const [[top, s1], [second, s2]] = ranked;
  let route = s1 > 0 ? top : (/\?\s*$/.test(raw) ? 'ask' : 'api');
  const margin = s1 - s2;
  const confidence = s1 >= 4 && margin >= 2 ? 'high' : s1 >= 2 && margin >= 1 ? 'medium' : 'low';
  if (route !== 'browser' && target && !target.tab) target = null; // a site to open matters only to the browser
  const reasons = signals.filter((x) => x.route === route && x.weight > 0).sort((a, b) => b.weight - a.weight).map((x) => x.why);
  const reason = reasons.length ? reasons.slice(0, 2).join('; ') : s1 === 0 ? 'nothing in the command points elsewhere' : 'default';
  const alternatives = ranked.filter(([r, s]) => r !== route && s > 0 && s >= s1 - 2).map(([r]) => r).slice(0, 2);
  if (confidence === 'low' && route === 'api' && !alternatives.length) alternatives.push('browser', 'ask');
  if (target) delete target._s;
  return { route, confidence, reason, signals, target: route === 'browser' ? target : null, scores, alternatives };
}

/** Remember how the owner routed a command: an entry per distinct wording, bounded and recent first. */
export function learn(list, text, route, { max = 200 } = {}) {
  const out = Array.isArray(list) ? list.filter((e) => e && Array.isArray(e.tokens)) : [];
  if (!ROUTE_IDS.includes(route)) return out;
  const tk = tokens(text);
  if (!tk.length) return out;
  const key = tk.slice().sort().join(' ');
  const i = out.findIndex((e) => e.tokens.slice().sort().join(' ') === key);
  if (i >= 0) {
    const e = out.splice(i, 1)[0];
    out.unshift(e.route === route ? { ...e, n: (e.n || 1) + 1, at: Date.now() } : { tokens: tk, route, n: 1, at: Date.now() });
  } else out.unshift({ tokens: tk, route, n: 1, at: Date.now() });
  return out.slice(0, max);
}

/** The site a browser task should start on, for engines that need a first page. */
export function siteFor(text) {
  const t = norm(text);
  return SITES.find((s) => s.url && s.names.some((n) => mentions(t, n))) || null;
}
