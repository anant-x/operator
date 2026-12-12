// Autopilot tab: hands the whole screen to the desktop agent running in the
// Operator launcher (apps/desktop/autopilot). Talks to it via window.operatorAutopilot.
import { defaultStore } from '../shared/storage.js';
import { buildAssistantBrief } from '../shared/assistantHandoff.js';

const $ = (id) => document.getElementById(id);
const api = (req) => window.operatorAutopilot(req);
let running = false, started = 0, actions = 0, cost = 0, timer = null, askId = null, fresh = false;
let handoffGoal = '', handoffPhase = 'idle';
const START_LABEL = '<span class="lux-glyph" aria-hidden="true">◆</span> Engage Autopilot';

const setStatus = (text, tone = '') => { const el = $('ap-status'); el.textContent = text; el.dataset.tone = tone; };
const fmt = (s) => s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
function stats() { $('ap-stats').textContent = `${actions} action${actions === 1 ? '' : 's'} · $${cost.toFixed(2)} · ${fmt(Math.round((Date.now() - started) / 1000))}`; }

function log(kind, text, extra) {
  const list = $('ap-log');
  list.querySelector('.ap-empty')?.remove();
  const li = document.createElement('li');
  li.className = 'ap-row ap-' + kind;
  const time = document.createElement('time');
  time.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const body = document.createElement('span');
  body.textContent = text;
  li.append(time, body);
  if (extra) { const small = document.createElement('small'); small.textContent = extra; li.append(small); }
  list.prepend(li);
  while (list.children.length > 400) list.lastChild.remove();
}

function setRunning(on) {
  running = on;
  // While running, the same box sends messages into the live run (redirect it, add details).
  $('ap-start').innerHTML = on ? '➤ Send to Autopilot' : START_LABEL;
  $('ap-goal').placeholder = on ? 'Tell Autopilot something while it works — it reads it on its next step.' : 'e.g. Open my Canvas course, download every lecture PDF into a folder called Week 5, then summarise what\'s due this week.';
  $('ap-stop').classList.toggle('hidden', !on);
  $('ap-queue').classList.toggle('hidden', !on);
  $('ap-new').classList.toggle('hidden', on);
  $('ap-live').classList.toggle('hidden', !on && !$('ap-frame').src);
  $('ap-pulse').classList.toggle('on', on);
  for (const id of ['ap-autonomy', 'ap-model', 'ap-effort', 'ap-minutes', 'ap-cost', 'ap-hide', 'ap-fast']) $(id).disabled = on;
  clearInterval(timer);
  if (on) { started = Date.now(); actions = 0; cost = 0; timer = setInterval(stats, 1000); stats(); }
}

async function init() {
  if (!window.operatorAutopilot) {
    setStatus('Autopilot runs from the Operator desktop launcher (Launch Operator.command or npm run desktop). Open this panel from there to control your screen.', 'warn');
    $('ap-start').disabled = true;
    return;
  }
  try {
    const s = await api({ kind: 'status' });
    if (!s.available) { setStatus(s.reason, 'warn'); $('ap-start').disabled = true; return; }
    setStatus(`Ready on ${s.platform === 'darwin' ? 'macOS' : s.platform}. Grant Screen Recording and Accessibility when macOS asks.`, 'ok');
    if (s.running) { handoffPhase = 'running'; setRunning(true); }
    renderQueue(s.queue || []);
    if (!s.running && s.interrupted) showResume(`Operator stopped unexpectedly during: “${s.interrupted.goal}”. Resume it? It will check the screen first and won't repeat steps that already happened.`);
    else if (!s.running && s.queue?.length) showResume(`${s.queue.length} queued task${s.queue.length === 1 ? ' is' : 's are'} waiting.`, 'Run queue');
  } catch (e) { setStatus(e.message, 'warn'); }
}

function showResume(text, label = 'Resume') {
  $('ap-resume-text').textContent = text;
  $('ap-resume-go').textContent = label;
  $('ap-resume').classList.remove('hidden');
}

function renderQueue(queue) {
  const list = $('ap-queue-list');
  list.replaceChildren(...queue.map((q, i) => {
    const li = document.createElement('li');
    const text = document.createElement('span');
    text.textContent = `${i + 1}. ${q.goal}`;
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.className = 'btn btn-xs btn-secondary'; cancel.textContent = 'Remove';
    cancel.addEventListener('click', (ev) => { if (ev.isTrusted) api({ kind: 'cancel', id: q.id }).then((r) => renderQueue(r.queue)).catch((err) => setStatus(err.message, 'warn')); });
    li.append(text, cancel);
    return li;
  }));
  list.classList.toggle('hidden', !queue.length);
}

async function apiKey() {
  const settings = await defaultStore.getSettings();
  return settings.provider === 'anthropic' ? settings.apiKey : '';
}

$('ap-resume-go').addEventListener('click', async (event) => {
  if (!event.isTrusted) return;
  $('ap-resume').classList.add('hidden');
  try { setRunning(true); await api({ kind: 'resume', apiKey: await apiKey() }); log('start', 'Resumed'); }
  catch (e) { setRunning(false); setStatus(e.message, 'warn'); }
});
$('ap-resume-discard').addEventListener('click', async (event) => {
  if (!event.isTrusted) return;
  $('ap-resume').classList.add('hidden');
  const r = await api({ kind: 'discard', queue: true }).catch((e) => { setStatus(e.message, 'warn'); return null; });
  if (r) renderQueue(r.queue);
});
$('ap-queue').addEventListener('click', async (event) => {
  if (!event.isTrusted || !running) return;
  const goal = $('ap-goal').value.trim();
  if (!goal) { setStatus('Type the next goal in the box, then press Queue next.', 'warn'); return; }
  try {
    const r = await api({
      kind: 'start', goal, autonomy: $('ap-autonomy').value, model: $('ap-model').value, effort: $('ap-effort').value,
      maxMinutes: Number($('ap-minutes').value), maxCostUsd: Number($('ap-cost').value), hide: $('ap-hide').checked, fast: $('ap-fast').checked,
      apiKey: await apiKey(),
    });
    $('ap-goal').value = '';
    log('start', `Queued #${r.position}: ${goal}`);
  } catch (e) { setStatus(e.message, 'warn'); }
});

$('ap-start').addEventListener('click', (event) => { if (event.isTrusted) engage(); });
async function engage() {
  if (running) {
    const text = $('ap-goal').value.trim();
    if (!text) return;
    try { await api({ kind: 'message', text }); log('you', 'You: ' + text); $('ap-goal').value = ''; }
    catch (e) { setStatus(e.message, 'warn'); }
    return;
  }
  const goal = $('ap-goal').value.trim();
  if (!goal) { setStatus('Describe the task first.', 'warn'); $('ap-goal').focus(); return; }
  const settings = await defaultStore.getSettings();
  if (settings.emergencyStop) { setStatus('Operator is paused. Unlock it (Pause all) first.', 'warn'); return; }
  const autonomy = $('ap-autonomy').value;
  try {
    handoffGoal = goal;
    handoffPhase = 'running';
    $('ap-frame').removeAttribute('src');
    setRunning(true);
    $('ap-live').classList.remove('hidden');
    log('start', 'Engaged: ' + goal, `${autonomy} · ${$('ap-model').selectedOptions[0].textContent}`);
    await api({
      kind: 'start', goal, autonomy, fresh,
      model: $('ap-model').value, effort: $('ap-effort').value,
      maxMinutes: Number($('ap-minutes').value), maxCostUsd: Number($('ap-cost').value),
      hide: $('ap-hide').checked, fast: $('ap-fast').checked,
      apiKey: settings.provider === 'anthropic' ? settings.apiKey : '',
    });
    fresh = false;
    $('ap-goal').value = '';
    setStatus('Working… type in the box to talk to it, hold Esc to stop instantly.', 'ok');
  } catch (e) { handoffPhase = 'stopped'; setRunning(false); setStatus(e.message, 'warn'); log('error', e.message); }
}

$('ap-stop').addEventListener('click', () => api({ kind: 'stop' }).catch(() => {}));
$('ap-clear').addEventListener('click', () => { $('ap-log').replaceChildren(); });
$('ap-new').addEventListener('click', async () => {
  fresh = true;
  handoffGoal = '';
  handoffPhase = 'idle';
  $('ap-frame').removeAttribute('src');
  $('ap-live').classList.add('hidden');
  await api({ kind: 'reset' }).catch(() => {});
  $('ap-log').replaceChildren();
  setStatus('New conversation. Your next goal starts fresh.', 'ok');
  $('ap-goal').focus();
});
$('ap-goal').addEventListener('keydown', (e) => {
  if (e.isTrusted && e.key === 'Enter' && !e.shiftKey && (e.metaKey || e.ctrlKey || running)) { e.preventDefault(); engage(); }
});
document.querySelectorAll('[data-ap]').forEach((chip) => chip.addEventListener('click', () => { if (!running) { $('ap-goal').value = chip.dataset.ap; $('ap-goal').focus(); } }));
window.addEventListener('keydown', (e) => { if (running && e.key === 'Escape') api({ kind: 'stop' }).catch(() => {}); });

const handoff = $('ap-handoff');
const handoffStatus = (text) => { $('ap-handoff-status').textContent = text; };

$('ap-handoff-open').addEventListener('click', (event) => {
  if (!event.isTrusted || handoff.open) return;
  const draft = $('ap-goal').value.trim();
  $('ap-handoff-brief').value = buildAssistantBrief({
    goal: draft || handoffGoal,
    phase: draft ? 'idle' : handoffPhase,
  });
  const frame = $('ap-frame').getAttribute('src') || '';
  const hasFrame = /^data:image\/(?:jpeg|png);base64,/.test(frame);
  $('ap-handoff-frame-wrap').classList.toggle('hidden', !hasFrame);
  if (hasFrame) $('ap-handoff-frame').src = frame;
  else $('ap-handoff-frame').removeAttribute('src');
  handoffStatus('');
  handoff.showModal();
  $('ap-handoff-brief').focus();
});
handoff.addEventListener('close', () => {
  $('ap-handoff-frame').removeAttribute('src');
  $('ap-handoff-brief').value = '';
});
$('ap-handoff-copy').addEventListener('click', async (event) => {
  if (!event.isTrusted) return;
  const field = $('ap-handoff-brief');
  try {
    if (!field.value.trim()) { handoffStatus('Enter a brief first.'); return; }
    await navigator.clipboard.writeText(field.value);
    handoffStatus('Brief copied. Paste it into ChatGPT.');
  } catch {
    field.select();
    handoffStatus('Clipboard unavailable. Press Command+C or Ctrl+C to copy the selected text.');
  }
});
$('ap-handoff-image').addEventListener('click', async (event) => {
  if (!event.isTrusted) return;
  try {
    const img = $('ap-handoff-frame');
    if (!img.complete || !img.naturalWidth || !img.naturalHeight) {
      handoffStatus('The frame isn’t ready to copy yet.');
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext('2d').drawImage(img, 0, 0);
    const png = new Promise((resolve, reject) => canvas.toBlob(
      (blob) => blob ? resolve(blob) : reject(new Error('Could not encode the frame.')), 'image/png'
    ));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    handoffStatus('Screen image copied. Paste it into ChatGPT only if you want to share it.');
  } catch {
    handoffStatus('Image copy isn’t available here. Right-click the preview and choose Copy image.');
  }
});

async function answer(approved) {
  if (!askId) return;
  const id = askId; askId = null;
  $('ap-ask').close();
  await api({ kind: 'answer', id, approved, answer: $('ap-ask-answer').value.trim() }).catch((e) => log('error', e.message));
}
$('ap-ask-yes').addEventListener('click', () => answer(true));
$('ap-ask-no').addEventListener('click', () => answer(false));
$('ap-ask').addEventListener('cancel', (e) => { e.preventDefault(); answer(false); });

window.addEventListener('operator-autopilot', ({ detail: e }) => {
  switch (e.type) {
    case 'status':
      if (e.phase === 'starting' && !running) { handoffPhase = 'running'; handoffGoal = e.goal || handoffGoal; setRunning(true); log('start', 'Started: ' + (e.goal || '')); }
      $('ap-phase').textContent = e.phase === 'thinking' ? `Thinking · turn ${e.turn}` : e.phase === 'verifying' ? 'Checking the result' : 'Starting';
      if (typeof e.cost === 'number') cost = e.cost;
      break;
    case 'frame': $('ap-frame').src = e.image; $('ap-frame').dataset.w = e.width; $('ap-frame').dataset.h = e.height; break;
    case 'thought': $('ap-thought').textContent = e.text.slice(0, 600); break;
    case 'say': log('say', e.text); break;
    case 'action':
      if (e.error) { log('error', `${e.name}: ${e.error}`); break; }
      actions += /click|type|key|scroll|drag|mouse|hold/.test(e.name) ? 1 : 0;
      $('ap-phase').textContent = e.text;
      log('action', e.text);
      if (e.point && $('ap-frame').dataset.w) {
        const ping = $('ap-ping');
        ping.style.left = (100 * e.point[0] / $('ap-frame').dataset.w) + '%';
        ping.style.top = (100 * e.point[1] / $('ap-frame').dataset.h) + '%';
        ping.classList.remove('hidden'); ping.style.animation = 'none'; void ping.offsetWidth; ping.style.animation = '';
      }
      break;
    case 'file': log('file', 'Saved ' + e.path); break;
    case 'ask': {
      askId = e.id;
      const approval = e.kind === 'approval';
      $('ap-ask-kind').textContent = approval ? `Approval needed · ${e.category}` : 'Operator has a question';
      $('ap-ask-text').textContent = e.text;
      $('ap-ask-details').textContent = e.details || '';
      $('ap-ask-answer').value = '';
      $('ap-ask-yes').textContent = approval ? 'Approve' : 'Send answer';
      $('ap-ask-no').textContent = approval ? 'Decline' : 'Skip';
      if (!$('ap-ask').open) $('ap-ask').showModal();
      chrome.notifications?.create({ type: 'basic', title: 'Operator needs you', message: e.text.slice(0, 180), iconUrl: chrome.runtime.getURL('icons/icon128.png') }).catch?.(() => {});
      break;
    }
    case 'done':
      handoffPhase = 'done';
      cost = e.cost; stats(); setRunning(false);
      $('ap-phase').textContent = 'Complete';
      log('done', e.summary, `Verified${e.check ? ': ' + e.check : ''} · ${e.actions} actions · ${e.turns} turns · $${e.cost.toFixed(2)}`);
      setStatus('Done. ' + e.summary.slice(0, 160), 'ok');
      break;
    case 'queue':
      renderQueue(e.queue || []);
      break;
    case 'stopped':
      handoffPhase = e.status === 'unverified' || e.status === 'needs_owner' ? e.status : 'stopped';
      cost = e.cost ?? cost; stats(); setRunning(false);
      if ($('ap-ask').open) $('ap-ask').close();
      $('ap-phase').textContent = e.error ? 'Stopped: error' : e.status === 'unverified' ? 'Not confirmed' : e.status === 'needs_owner' ? 'Needs you' : 'Stopped';
      log(e.error ? 'error' : 'stop', e.reason);
      setStatus(e.reason, e.error ? 'warn' : '');
      break;
  }
});

// Pause all (extension shortcut / menu bar) also halts Autopilot.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.operator_emergency_v10?.newValue && running) api({ kind: 'stop' }).catch(() => {});
});

init();
