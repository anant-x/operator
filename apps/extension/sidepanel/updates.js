// Settings → Updates: the Operator app's updater, through window.operatorUpdate(request), which
// the desktop launcher exposes to this panel only. In Chrome without the app the section says so.
const $ = (id) => document.getElementById(id);
const available = () => typeof window.operatorUpdate === 'function';
const call = (request) => window.operatorUpdate(request);
const BUSY = ['checking', 'downloading', 'verifying', 'installing'];
const EVENTS = {
  downloaded: 'Downloaded', installed: 'Installed', install_started: 'Installing', rolled_back: 'Rolled back',
  rolled_back_by_owner: 'Went back', rollback_started: 'Going back', rejected: 'Refused', download_rejected: 'Download refused',
  install_failed: 'Install failed', check_failed: 'Check failed', aborted: 'Not installed', rollback_failed: 'Rollback failed',
};
let timer = null;

function describe(s) {
  const current = s.current ? `Operator ${s.current.version}` : 'Operator';
  switch (s.state) {
    case 'disabled': return s.disabled;
    case 'checking': return 'Checking for updates…';
    case 'downloading': return `Downloading ${s.available?.version} — ${Math.round((s.progress || 0) * 100)}%`;
    case 'verifying': return `Verifying ${s.available?.version}…`;
    case 'ready': return `${s.ready.version} is ready.${s.waiting ? ` Waiting: ${s.waiting}` : ''}${s.blocker ? ` ${s.blocker}` : ''}`;
    case 'installing': return `Installing ${s.ready?.version}. Operator restarts in a moment.`;
    case 'up_to_date': return `${current} is up to date.`;
    case 'blocked': return s.blocked ? `Operator ${s.blocked.version} is available but ${s.blocked.can_retry ? 'could not be installed yet' : 'is blocked on this Mac'}: ${s.blocked.reason}` : current;
    case 'waiting': return `Waiting: ${s.waiting}`;
    case 'error': return `${current}. ${s.error}`;
    default: return s.notice || current;
  }
}

function render(s) {
  const on = s.enabled;
  $('update-state').textContent = [describe(s), s.state !== 'idle' && s.notice ? s.notice : ''].filter(Boolean).join(' ');
  $('update-channel').value = s.settings?.channel || 'stable';
  $('update-auto').checked = s.settings?.auto !== false;
  for (const id of ['update-channel', 'update-auto', 'update-check']) $(id).disabled = !on || s.state === 'installing';
  $('update-install').classList.toggle('hidden', !(on && s.ready && s.state !== 'installing'));
  $('update-install').textContent = s.ready ? `Install ${s.ready.version} Now` : 'Install Now';
  const back = s.rollback;
  $('update-rollback').classList.toggle('hidden', !(on && back));
  $('update-rollback').disabled = !back?.possible || s.state === 'installing';
  $('update-rollback').textContent = back ? `Go back to ${back.version}` : '';
  $('update-rollback').title = back?.reason || '';
  $('update-history').replaceChildren(...(s.history || []).map((e) => {
    const li = document.createElement('li');
    const when = new Date(e.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    li.textContent = `${when} · ${EVENTS[e.event] || e.event} ${e.to?.version || ''}${e.reason ? ` — ${e.reason}` : ''}`;
    return li;
  }));
  clearTimeout(timer);
  if (BUSY.includes(s.state) && !$('settings-sheet').classList.contains('hidden')) timer = setTimeout(refresh, 1500);
}

async function refresh() {
  if (!available()) return;
  try { render(await call({ kind: 'status' })); }
  catch (e) { $('update-state').textContent = e.message; }
}

async function act(request, confirmText) {
  if (confirmText && !confirm(confirmText)) return;
  try { await call(request); } catch (e) { $('update-state').textContent = e.message; return; }
  await refresh();
}

if (available()) {
  $('update-check').addEventListener('click', () => { $('update-state').textContent = 'Checking for updates…'; act({ kind: 'check' }); });
  $('update-install').addEventListener('click', () => act({ kind: 'install' }, 'Operator restarts to install the update. Tasks in progress are saved and continue afterwards.'));
  $('update-rollback').addEventListener('click', () => act({ kind: 'rollback' }, 'Go back to the previous version? Operator restarts, and the current version is not offered again.'));
  $('update-channel').addEventListener('change', (e) => act({ kind: 'settings', channel: e.target.value }));
  $('update-auto').addEventListener('change', (e) => act({ kind: 'settings', auto: e.target.checked }));
  $('btn-open-settings')?.addEventListener('click', refresh);
  refresh();
}
