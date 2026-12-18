// The command composer, shared by the Command section and the floating command window.
// Text, a route Operator suggests (the owner can change it), attachments, a screenshot and
// push-to-talk voice. Submitting goes to the host's command.submit, which enforces the policies.
import { el, fill, btn, chip, toast, clip, describeSchedule } from './ui.js';

const MAX_FILES = 10, MAX_BYTES = 20 * 1024 * 1024;
const ROUTE_LABEL = { ask: 'Ask', desktop: 'Autopilot', browser: 'Browser', research: 'Research', communication: 'Message', development: 'Code', api: 'Tools' };

const readFile = (file) => new Promise((resolve, reject) => {
  if (file.size > MAX_BYTES) return reject(Error(`${file.name} is larger than 20 MB.`));
  const r = new FileReader();
  r.onload = () => resolve({ name: file.name || 'attachment', data: String(r.result) });
  r.onerror = () => reject(Error(`${file.name} could not be read.`));
  r.readAsDataURL(file);
});

/**
 * @param {{rpc:Function, compact?:boolean, onSubmitted?:(result:object, text:string)=>void, placeholder?:string}} o
 */
export function composer({ rpc, compact = false, onSubmitted = () => {}, placeholder }) {
  let routes = {}, sched = null, suggested = null, chosen = null, attachments = [], context = null, busy = false, classifySeq = 0, why = null;
  const text = el('textarea', { rows: compact ? 2 : 3, placeholder: placeholder || 'What should Operator do? Ask a question, describe a task, or paste something.', 'aria-label': 'Command', spellcheck: 'true' });
  const routeRow = el('div', { class: 'inline', role: 'radiogroup', 'aria-label': 'Who handles it' });
  const files = el('div', { class: 'attach-list' });
  const picker = el('input', { type: 'file', multiple: true, hidden: true });
  const reason = el('span', { class: 'muted', style: { fontSize: 'var(--t-sm)' } });
  const send = btn('Run', () => submit(), 'primary', { title: 'Run (⌘Enter)' });
  const shot = btn('Screenshot', () => screenshot(), 'ghost small', { title: 'Attach a screenshot of the screen' });
  const attach = btn('Attach', () => picker.click(), 'ghost small', { title: 'Attach files' });
  const mic = btn('Hold to talk', null, 'ghost small', { 'aria-pressed': 'false', title: 'Hold to talk' });
  // Browser agents work in the owner's Chrome, or in a named profile of the separate browser.
  const profile = el('select', { class: 'field', 'aria-label': 'Browser profile', hidden: true, style: { width: 'auto', height: '24px', padding: '0 6px', fontSize: 'var(--t-sm)' } });
  let profilesLoaded = false;
  async function loadProfiles() {
    if (profilesLoaded) return;
    profilesLoaded = true;
    const list = await rpc('browser.profiles').catch(() => []);
    fill(profile, el('option', { value: '' }, 'Your Chrome'), list.map((p) => el('option', { value: p.name }, `Separate browser: ${p.name}`)));
  }
  const priority = el('select', { class: 'field', 'aria-label': 'Priority', style: { width: 'auto', height: '24px', padding: '0 6px', fontSize: 'var(--t-sm)' } },
    el('option', { value: '0' }, 'Normal'), el('option', { value: '20' }, 'High'), el('option', { value: '-20' }, 'Low'));

  function renderRoutes() {
    const active = chosen || suggested;
    const when = sched ? describeSchedule(sched.schedule) : '';
    const labels = { ...(sched ? { schedule: `Schedule: ${when}` } : {}), ...ROUTE_LABEL };
    const about = { ...routes, ...(sched ? { schedule: `${when}: ${routes[sched.route] || sched.route}. Runs without asking again; your approval rules still apply` } : {}) };
    fill(routeRow, ...Object.keys(labels).filter((r) => about[r]).map((r) => el('button', {
      type: 'button', role: 'radio', class: `chip${r === active ? ' gilt' : ''}`, 'aria-checked': String(r === active), title: about[r],
      style: { cursor: 'pointer', background: 'none' }, onclick: () => { chosen = chosen === r ? null : r; renderRoutes(); },
    }, labels[r])));
    // Why Operator suggests it, which open tab a browser agent would use, and, when it is only a
    // guess, which other agents could handle it (a choice teaches Operator for next time).
    let note = '';
    if (active && !chosen && active !== 'schedule' && why) {
      const tab = why.target?.tab != null ? ` It works in your open tab: ${clip(why.target.title || why.target.host || 'Chrome tab', 60)}${why.target.host ? ` (${why.target.host})` : ''}.` : '';
      note = why.confidence === 'low'
        ? ` Not sure: ${ROUTE_LABEL[active] || active} is a guess${why.alternatives.length ? `; ${why.alternatives.map((a) => ROUTE_LABEL[a] || a).join(' or ')} could also fit` : ''}. Pick one to teach Operator.`
        : ` Because ${why.reason}.${tab}`;
    }
    reason.textContent = active ? (chosen ? about[active] : `Suggested: ${about[active]}.${note}`) : '';
    profile.hidden = active !== 'browser';
    if (active === 'browser') loadProfiles();
  }
  async function classify() {
    const seq = ++classifySeq;
    const r = await rpc('command.classify', { text: text.value, ...(context ? { context } : {}) }).catch(() => null);
    if (!r || seq !== classifySeq) return;
    routes = r.routes || routes;
    sched = r.schedule || null;
    why = r.route ? { reason: r.reason, confidence: r.confidence, target: r.target || null, alternatives: r.alternatives || [] } : null;
    if (chosen === 'schedule' && !sched) chosen = null;
    suggested = sched && !text.value.trim().endsWith('?') ? 'schedule' : r.route;
    renderRoutes();
  }
  let ct = null;
  text.addEventListener('input', () => { clearTimeout(ct); ct = setTimeout(classify, 160); });
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } });

  function renderFiles() {
    fill(files, ...attachments.map((a, i) => el('span', { class: 'chip' }, clip(a.name, 40),
      el('button', { type: 'button', class: 'btn ghost small', style: { height: '18px', padding: '0 4px' }, 'aria-label': `Remove ${a.name}`, onclick: () => { attachments.splice(i, 1); renderFiles(); } }, 'Remove'))),
    context?.app ? chip(`Context: ${context.app}`, 'gilt') : null);
  }
  async function addFiles(list) {
    for (const f of [...list]) {
      if (attachments.length >= MAX_FILES) { toast('Attach at most 10 files.', 'bad'); break; }
      try { attachments.push(await readFile(f)); } catch (e) { toast(e.message, 'bad'); }
    }
    renderFiles();
  }
  picker.addEventListener('change', () => { addFiles(picker.files); picker.value = ''; });
  text.addEventListener('paste', (e) => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); addFiles(fs); } });

  async function screenshot() {
    shot.disabled = true;
    try {
      const r = await rpc('capture.screen', {});
      attachments.push({ name: `screen-${new Date().toISOString().slice(11, 19).replaceAll(':', '')}.jpg`, data: r.image });
      if (r.app) context = { ...(context || {}), app: r.app };
      renderFiles();
    } catch (e) { toast(e.message, 'bad'); }
    shot.disabled = false;
  }

  // Push to talk: record while held, then transcribe through the host (the key stays in the keychain).
  let rec = null, chunks = [];
  async function startTalk() {
    if (rec) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      chunks = [];
      rec = new MediaRecorder(stream);
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks, { type: rec?.mimeType || 'audio/webm' });
        rec = null;
        mic.setAttribute('aria-pressed', 'false');
        mic.textContent = 'Transcribing';
        try {
          const data = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result)); fr.onerror = rej; fr.readAsDataURL(blob); });
          const r = await rpc('voice.transcribe', { audio: data });
          if (r.text) { text.value = (text.value ? text.value + ' ' : '') + r.text; classify(); text.focus(); }
        } catch (e) { toast(e.message, 'bad'); }
        mic.textContent = 'Hold to talk';
      };
      rec.start();
      mic.setAttribute('aria-pressed', 'true');
      mic.textContent = 'Listening';
    } catch (e) { rec = null; toast(e.name === 'NotAllowedError' ? 'Allow the microphone for Operator in System Settings, Privacy & Security.' : e.message, 'bad'); }
  }
  const stopTalk = () => { if (rec?.state === 'recording') rec.stop(); };
  mic.addEventListener('pointerdown', (e) => { e.preventDefault(); startTalk(); });
  mic.addEventListener('pointerup', stopTalk);
  mic.addEventListener('pointerleave', stopTalk);
  mic.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); startTalk(); } });
  mic.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') stopTalk(); });

  async function submit() {
    const value = text.value.trim();
    if (!value || busy) { text.focus(); return; }
    busy = true; send.disabled = true; send.textContent = 'Starting';
    try {
      const route = chosen || suggested;
      if (route === 'schedule' && (attachments.length || context)) throw Error('A schedule cannot carry attachments or screen context. Run it now, or remove them.');
      const r = route === 'schedule'
        ? await rpc('command.submit', { text: value, schedule: true })
        : await rpc('command.submit', { text: value, route: chosen || undefined, attachments, context, priority: Number(priority.value) || 0, ...(route === 'browser' && profile.value ? { route: 'browser', profile: profile.value } : {}) });
      onSubmitted(r, value);
      text.value = ''; attachments = []; context = null; chosen = null; suggested = null; sched = null;
      renderFiles(); renderRoutes();
    } catch (e) { toast(e.message, 'bad'); }
    busy = false; send.disabled = false; send.textContent = 'Run';
  }

  const node = el('div', { class: 'composer' }, text, files,
    el('div', { class: 'bar' }, routeRow, el('div', { class: 'right' }, profile, compact ? null : priority, send)),
    el('div', { class: 'bar' }, attach, shot, mic, reason), picker);
  node.addEventListener('dragover', (e) => { e.preventDefault(); node.style.borderColor = 'var(--gilt)'; });
  node.addEventListener('dragleave', () => { node.style.borderColor = ''; });
  node.addEventListener('drop', (e) => { e.preventDefault(); node.style.borderColor = ''; addFiles(e.dataTransfer.files); });
  classify();
  return {
    node, focus: () => text.focus(), submit, startTalk, stopTalk,
    setText(v) { if (typeof v === 'string' && v) { text.value = v; classify(); } text.focus(); },
    setContext(c) { context = c; renderFiles(); },
  };
}

/** Waits for an intel.answer event for a question id (from the shared event stream). */
export function awaitAnswer(subscribe, id, timeoutMs = 120_000) {
  return new Promise((resolve) => {
    const off = subscribe((e) => {
      if (e.kind === 'core' && e.data?.type === 'intel.answer' && e.data?.data?.id === id) { off(); clearTimeout(t); resolve(e.data.data); }
    });
    const t = setTimeout(() => { off(); resolve(null); }, timeoutMs);
  });
}
