// The floating command window: opened from anywhere with the command shortcut (Option+Space by
// default) or push to talk. It runs a command and shows what happened, then gets out of the way.
import { rpc, native, on, connected } from './bridge.js';
import { el, fill, btn, chip, clip, KIND, describeSchedule } from './ui.js';
import { composer } from './composer.js';

const results = document.getElementById('results');
const state = document.getElementById('cmd-state');
const listeners = new Set();
const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
on('event', (msg) => { for (const fn of [...listeners]) fn({ kind: msg?.channel, data: msg?.data }); });

const systemDark = matchMedia('(prefers-color-scheme: dark)');
function theme(s) {
  const t = s?.theme === 'system' ? (systemDark.matches ? 'obsidian' : 'light') : s?.theme || 'obsidian';
  document.documentElement.dataset.theme = t;
}
on('settings', theme);

const hide = () => native('command_window', { open: false }).catch(() => {});
let voiceOn = true;

function addResult(node) {
  results.prepend(node);
  while (results.children.length > 6) results.lastChild.remove();
}

const c = composer({
  rpc, compact: true, placeholder: 'Ask or tell Operator anything',
  onSubmitted: (r, text) => {
    if (r.route === 'ask') {
      const box = el('div', { class: 'result' }, el('b', {}, clip(text, 120)), el('p', { class: 'muted' }, 'Looking through what Operator knows'));
      addResult(box);
      const off = subscribe((e) => {
        if (e.kind !== 'core' || e.data?.type !== 'intel.answer' || e.data?.data?.id !== r.question.id) return;
        off();
        const a = e.data.data;
        fill(box, el('b', {}, clip(text, 120)), el('p', {}, a.answer || a.error || 'No answer.'));
        if (a.answer && settings?.voice?.speakReplies) rpc('voice.speak', { text: a.answer.slice(0, 1500) }).catch(() => {});
      });
      setTimeout(off, 120_000);
    } else if (r.route === 'desktop') {
      addResult(el('div', { class: 'result' }, chip('Autopilot', 'gilt'), ' ', r.autopilot?.queued ? `Queued (position ${r.autopilot.position})` : 'Started on this computer'));
      if (!r.autopilot?.queued) setTimeout(hide, 900);
    } else if (r.route === 'schedule') {
      addResult(el('div', { class: 'result' }, chip('Scheduled', 'gilt'), ' ', describeSchedule(r.schedule),
        el('p', { class: 'muted' }, clip(r.automation?.task?.goal || text, 140), ' ', btn('Show in Operator', () => native('open_window', { main: true, section: 'automations' }), 'ghost small'))));
    } else {
      addResult(el('div', { class: 'result' }, chip(KIND[r.route] || r.route, 'gilt'), ' ', clip(text, 100),
        el('p', { class: 'muted' }, 'Started. ', btn('Show in Operator', () => native('open_window', { main: true, section: 'agents' }), 'ghost small'))));
    }
  },
});
document.getElementById('composer').append(c.node);

let settings = null;
async function init() {
  if (!connected) { state.textContent = 'Not connected to Operator'; return; }
  settings = await rpc('settings.get').catch(() => null);
  theme(settings);
  voiceOn = settings?.voice?.enabled !== false;
  const info = await rpc('app.info').catch(() => null);
  state.textContent = info?.halted ? 'Operator is stopped' : 'Operator';
}
init();

on('command-open', (p) => { c.setText(p?.text || ''); init(); });
// Push to talk: the shortcut's press and release arrive here while the window is open.
on('voice', (p) => { if (!voiceOn) return; if (p?.pressed) c.startTalk(); else c.stopTalk(); });
on('halted', (p) => { state.textContent = p?.halted ? 'Operator is stopped' : 'Operator'; });

addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); hide(); } });
c.focus();
