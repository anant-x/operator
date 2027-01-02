import {workflow} from '../shared/workflows.js';
// @ts-check
import { getAsset, saveAsset } from '../media/library.js';
import { API_PROVIDERS, MSG_TYPE, TASK_STATUS, MEMORY_TYPES } from '../shared/types.js';
import { nextTo } from '../shared/vendor/target.js';

const $ = (id) => document.getElementById(id);

let appState = null;
let continueChatId = null;
let currentMemoryFilter = 'all';
let elapsedTimer = null;
let attachedVideo = null;
$('share-screen').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('media/screen.html') });
$('clip-source').onchange = async e => {
  const file = e.target.files[0];
  if (!file) return;
  const url = URL.createObjectURL(file);
  const probe = document.createElement('video');
  $('btn-send').disabled = true;
  try {
    await new Promise((ok, fail) => {
      probe.onloadedmetadata = ok;
      probe.onerror = () => fail(new Error('Unsupported video file.'));
      probe.src = url;
    });
    attachedVideo = await saveAsset(file, file.name, { duration: Number.isFinite(probe.duration) ? probe.duration : null });
    $('media-state').textContent = 'Attached ' + file.name;
  } catch (err) { $('media-state').textContent = err.message; }
  finally { URL.revokeObjectURL(url); $('btn-send').disabled = false; }
};
$('save-clip').onclick = async () => {
  const asset = await getAsset(appState.currentTask.clip.id);
  if (!asset) return;
  const link = document.createElement('a');
  link.href = URL.createObjectURL(asset.blob);
  link.download = asset.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
};

async function send(type, payload = {}) {
  return chrome.runtime.sendMessage({ type, ...payload });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

// ---- Navigation (Segmented Control + Slide-over Sheets) ----
document.querySelectorAll('.seg-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.getAttribute('data-tab');
    document.querySelectorAll('.seg-tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${tab}`));
  });
});

$('btn-open-history').addEventListener('click', () => $('history-sheet').classList.remove('hidden'));
$('btn-close-history').addEventListener('click', () => $('history-sheet').classList.add('hidden'));
$('history-sheet').addEventListener('click', (e) => {
  if (e.target === $('history-sheet')) $('history-sheet').classList.add('hidden');
});

$('btn-open-settings').addEventListener('click', () => $('settings-sheet').classList.remove('hidden'));
$('btn-close-settings').addEventListener('click', () => $('settings-sheet').classList.add('hidden'));
$('settings-sheet').addEventListener('click', (e) => {
  if (e.target === $('settings-sheet')) $('settings-sheet').classList.add('hidden');
});

// Theme toggle
$('btn-theme').addEventListener('click', async () => {
  const isDark = !document.body.classList.contains('dark');
  document.body.classList.toggle('dark', isDark);
  if (appState?.settings) {
    await send(MSG_TYPE.SAVE_SETTINGS, { settings: { ...appState.settings, darkMode: isDark } });
  }
});

// ---- Rendering ----
function renderState(state) {
  if (!state) return;
  appState = state;
  document.body.classList.toggle('dark', Boolean(state.settings?.darkMode));

  if (state.settings && state.settings.onboardingCompleted === false) {
    $('onboarding-modal').classList.remove('hidden');
  }

  renderTask(state.currentTask || {});
  const suggestions = state.suggestions || [];
  $('follow-up-card').classList.toggle('hidden', !suggestions.length);
  $('follow-ups').replaceChildren(...suggestions.map(item => {
    const row = document.createElement('p');
    row.append(document.createTextNode(item.title + ' · ' + item.reason + ' '));
    for (const [label,dismiss] of [['Research',false],['Dismiss',true]]) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'btn btn-xs btn-secondary'; button.textContent = label;
      button.onclick = () => send('OPERATOR_FOLLOW_UP', { id: item.id, dismiss });
      row.append(button);
    }
    return row;
  }));
  renderQueue(state.queue || []);
  renderPrompts(state.prompts || []);
  renderProjects(state.projects || []);
    renderParallelState(state.parallelState || { maxWorkers: 6, active: 0, failed: 0, agents: [] });
  renderCanvas(state.canvasData || {});
  renderTrustedDomains(state.settings?.allowedDomains || '');
  renderDots(state.dots || []);
  renderWatches(state.watches || []);
  renderMemories(state.memories || []);
  renderAuditLog(state.auditLog || []);
  renderHistory(state.taskHistory || []);
  if (!$('profile-form').dataset.dirty) populateProfile(state.userProfile || {});
  if (!$('settings-form').dataset.dirty) populateSettings(state.settings || {});
}

function renderTask(task) {
  $('chess-match').classList.toggle('hidden', !task.chessMatch);
  if (task.chessMatch) {
    const symbols = { K:'♔', Q:'♕', R:'♖', B:'♗', N:'♘', P:'♙', k:'♚', q:'♛', r:'♜', b:'♝', n:'♞', p:'♟' };
    $('chess-board').replaceChildren(...task.chessMatch.pos.board.flatMap((row,r) => row.map((piece,f) => {
      const square = document.createElement('span');
      square.className = (f+r)%2 ? 'dark-square' : 'light-square';
      square.textContent = symbols[piece] || '';
      square.title = 'abcdefgh'[f] + (8-r);
      return square;
    })));
    $('chess-state').textContent = task.chessMatch.result || ((task.chessMatch.difficulty||'medium')+' bot · Last move · ' + (task.chessMatch.moves.at(-1) || 'Starting position'));
  }
  $('save-clip').classList.toggle('hidden', !task.clip?.id);
  const status = task.status || TASK_STATUS.IDLE;
  $('btn-answer').classList.toggle('hidden', status !== TASK_STATUS.WAITING_USER_INPUT);
  const active =
    status === TASK_STATUS.RUNNING ||
    status === TASK_STATUS.PAUSED ||
    status === TASK_STATUS.WAITING_APPROVAL ||
    status === TASK_STATUS.WAITING_USER_INPUT ||
    status === TASK_STATUS.MONITORING;

  // Dynamic Live Activity Pill
  $('live-pill-wrap').classList.toggle('hidden', !active);
  $('phase-text').textContent = task.currentPhaseDetail || status;
  let domain = '—';
  try {
    if (task.activeUrl) domain = new URL(task.activeUrl).hostname;
  } catch {}
  $('task-active-url').textContent = domain;
  $('task-step-count').textContent = `${task.totalSteps || 0} steps`;

  if (elapsedTimer) clearInterval(elapsedTimer);
  if (active && task.startedAt) {
    const updateElapsed = () => {
      const cost = task.usage?.estimatedCostUsd ? ` · $${task.usage.estimatedCostUsd.toFixed(4)}` : '';
      $('task-elapsed').textContent = `${formatDuration(Date.now() - task.startedAt)}${cost}`;
    };
    updateElapsed();
    elapsedTimer = setInterval(updateElapsed, 1000);
  } else {
    $('task-elapsed').textContent = '0s';
  }

  $('btn-pause').classList.toggle('hidden', status !== TASK_STATUS.RUNNING);
  $('btn-resume').classList.toggle('hidden', status !== TASK_STATUS.PAUSED);
  $('btn-stop').classList.toggle('hidden', !active);

  // Task Card
  const showCard = Boolean(task.goal);
  $('task-card').classList.toggle('hidden', !showCard);
  if (showCard) {
    $('task-goal-text').textContent = task.title || task.goal;
    const pill = $('task-status-pill');
    pill.textContent = status.replace(/_/g, ' ');
    pill.className = `status-pill status-${status}`;
    $('btn-export-json').classList.toggle('hidden', !task.extractedData && status !== TASK_STATUS.COMPLETED);

    const planList = $('plan-list');
    planList.innerHTML = '';
    for (const item of task.plan || []) {
      const li = document.createElement('li');
      li.className = item.status || 'pending';
      const icon = item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '●' : item.status === 'failed' ? '✕' : '○';
      li.textContent = `${icon} ${item.title}`;
      planList.appendChild(li);
    }

    const ev = task.evidence || [];
    $('evidence-box').classList.toggle('hidden', ev.length === 0);
    $('evidence-list').innerHTML = ev.map((e) => `<li>${escapeHtml(e)}</li>`).join('');
  }

  // Error Card
  $('error-card').classList.toggle('hidden', status !== TASK_STATUS.FAILED || !task.error);
  $('error-msg').textContent = task.error || '';

  // Approval Modal Sheet
  const approval = task.pendingApproval;
  $('approval-card').classList.toggle('hidden', status !== TASK_STATUS.WAITING_APPROVAL || !approval);
  if (approval) {
    const risk = $('approval-risk');
    risk.textContent = `${approval.riskLevel || 'medium'} risk`;
    risk.className = `risk-badge ${approval.riskLevel || 'medium'}`;
    $('approval-action-type').textContent = approval.decision?.action?.type || '';
    const inApp = approval.authority === 'operator';
    $('approval-reason').textContent = `${approval.reason || 'Confirmation required.'}${inApp ? ' This task came from the Operator app: approve it there. You can decline it here.' : ''}`;
    $('btn-approve').classList.toggle('hidden', inApp);
    $('btn-reject').textContent = inApp ? 'Decline' : 'Cancel';
    const target = approval.targetElement
      ? `Target: ${approval.targetElement.label || approval.targetElement.text || approval.targetElement.operatorId}${nextTo(approval.targetElement)}`
      : approval.decision?.action?.url || '';
    $('approval-target').textContent = target;
  }

  // Chat Feed
  const feed = $('chat-feed');
  const msgs = task.messages || [];
  $('empty-state').classList.toggle('hidden', msgs.length > 0);
  Array.from(feed.querySelectorAll('.msg-bubble')).forEach((el) => el.remove());
  for (const m of msgs) {
    const div = document.createElement('div');
    div.className = `msg-bubble ${m.role === 'user' ? 'msg-user' : 'msg-assistant'}`;
    div.textContent = m.text;
    feed.appendChild(div);
  }
  feed.scrollTop = feed.scrollHeight;

  // Activity Logs + Structured Telemetry Trace
  const logs = task.logs || [];
  const steps = task.stepHistory || [];
  $('activity-count').textContent = String(steps.length || logs.length);
  const traceHtml = steps
    .slice(-15)
    .reverse()
    .map(
      (s) =>
        `<div class="log-item"><strong>#${s.stepNumber} ${escapeHtml(s.action?.type || '')}</strong> · policy:${escapeHtml(s.policyRule || 'ok')} (${escapeHtml(s.riskLevel || 'low')}) · ${s.verified ? '✓ verified' : '⚠ unverified'}</div>`
    )
    .join('');
  const logsHtml = logs
    .slice(-25)
    .reverse()
    .map((l) => `<div class="log-item">[${new Date(l.timestamp).toLocaleTimeString()}] ${escapeHtml(l.message)}</div>`)
    .join('');
  $('activity-feed').innerHTML = traceHtml + logsHtml;

  if ($('permission-mode-select')) $('permission-mode-select').value = appState?.settings?.permissionMode || 'ask';
}

function renderQueue(queue) {
  $('queue-bar').classList.toggle('hidden', queue.length === 0);
  $('queue-text').textContent = `${queue.length} queued`;
}

function renderPrompts(prompts) {
  const sel = $('prompt-select');
  const cur = sel.value;
  sel.innerHTML = '<option value="">Prompts…</option>';
  for (const p of prompts) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    sel.appendChild(opt);
  }
  sel.value = cur;
}

function renderDots(dots) {
  const activeCount = dots.filter((d) => d.enabled).length;
  $('dots-count-badge').textContent = String(activeCount);
  const container = $('dots-list');
  if (!dots.length) {
    container.innerHTML = '<p class="hint">No Dots yet. Create one to automate recurring research or monitoring.</p>';
    return;
  }
  container.innerHTML = dots
    .map(
      (d) => `
    <div class="dot-card">
      <div class="dot-top">
        <div class="dot-identity">
          <div class="dot-badge-icon" style="background:${escapeHtml(d.color || '#007AFF')}">${escapeHtml((d.name || 'D')[0].toUpperCase())}</div>
          <div>
            <div class="dot-name">${escapeHtml(d.name)}</div>
            <div class="dot-meta">${escapeHtml(d.schedule)} · ${d.permissions === 'read_only' ? 'Read-only' : 'Standard'}</div>
          </div>
        </div>
        <span class="status-pill status-${d.status === 'working' ? 'running' : d.enabled ? 'completed' : 'idle'}">${escapeHtml(d.status || 'active')}</span>
      </div>
      <p class="dot-desc">${escapeHtml(d.instructions)}</p>
      ${d.lastSummary ? `<div class="hint" style="margin:0;">Latest: ${escapeHtml(d.lastSummary)}</div>` : ''}
      <div class="dot-footer">
        <div style="display:flex;gap:6px;">
          <button class="btn btn-xs btn-primary" data-dot-run="${escapeHtml(d.id)}">Run Now</button>
          <button class="btn btn-xs btn-secondary" data-dot-toggle="${escapeHtml(d.id)}" data-enabled="${d.enabled ? '1' : '0'}">${d.enabled ? 'Pause' : 'Enable'}</button>
        </div>
        <button class="btn btn-xs btn-danger-outline" data-dot-del="${escapeHtml(d.id)}">Delete</button>
      </div>
    </div>`
    )
    .join('');

  container.querySelectorAll('[data-dot-run]').forEach((b) =>
    b.addEventListener('click', () => {
      send(MSG_TYPE.RUN_DOT, { id: b.getAttribute('data-dot-run') });
      document.querySelector('.seg-tab[data-tab="agent"]').click();
    })
  );
  container.querySelectorAll('[data-dot-toggle]').forEach((b) =>
    b.addEventListener('click', () =>
      send(MSG_TYPE.TOGGLE_DOT, { id: b.getAttribute('data-dot-toggle'), enabled: b.getAttribute('data-enabled') !== '1' })
    )
  );
  container.querySelectorAll('[data-dot-del]').forEach((b) =>
    b.addEventListener('click', () => send(MSG_TYPE.DELETE_DOT, { id: b.getAttribute('data-dot-del') }))
  );
}

function renderWatches(watches) {
  const list = $('watch-list');
  if (!watches.length) {
    list.innerHTML = '<p class="hint">No active page watches.</p>';
    return;
  }
  list.innerHTML = watches
    .map(
      (w) => `
    <div class="list-item">
      <div class="list-item-top">
        <strong>${escapeHtml(w.label)}</strong>
        <span class="status-pill ${w.enabled ? 'status-running' : ''}">${w.enabled ? 'Watching' : 'Paused'}</span>
      </div>
      <div class="hint" style="margin:0;">${w.mode === 'text' ? `Pattern: "${escapeHtml(w.pattern)}"` : 'Any page change'} · every ${w.intervalSec}s · Last checked: ${w.lastCheckedAt ? new Date(w.lastCheckedAt).toLocaleTimeString() : 'pending'}</div>
      <div class="form-footer">
        <button class="btn btn-xs btn-secondary" data-watch-toggle="${escapeHtml(w.id)}" data-enabled="${w.enabled ? '1' : '0'}">${w.enabled ? 'Pause' : 'Resume'}</button>
        <button class="btn btn-xs btn-danger-outline" data-watch-del="${escapeHtml(w.id)}">Remove</button>
      </div>
    </div>`
    )
    .join('');

  list.querySelectorAll('[data-watch-toggle]').forEach((b) =>
    b.addEventListener('click', () =>
      send(MSG_TYPE.TOGGLE_WATCH, { id: b.getAttribute('data-watch-toggle'), enabled: b.getAttribute('data-enabled') !== '1' })
    )
  );
  list.querySelectorAll('[data-watch-del]').forEach((b) =>
    b.addEventListener('click', () => send(MSG_TYPE.REMOVE_WATCH, { id: b.getAttribute('data-watch-del') }))
  );
}

function renderMemories(memories) {
  const filtered = currentMemoryFilter === 'all' ? memories : memories.filter((m) => (m.type || 'personal') === currentMemoryFilter);
  const list = $('memory-list');
  if (!filtered.length) {
    list.innerHTML = '<p class="hint">No memories in this category yet.</p>';
    return;
  }
  list.innerHTML = filtered
    .slice(0, 60)
    .map(
      (m) => `
    <div class="list-item">
      <div class="list-item-top">
        <span class="mem-type-badge">${escapeHtml(m.type || 'personal')}</span>
        <span class="hint" style="margin:0;">${Math.round((m.confidence ?? 0.85) * 100)}% conf</span>
      </div>
      <div>${escapeHtml(m.text)}</div>
      <div class="form-footer">
        <button class="btn btn-xs btn-danger-outline" data-mem-del="${escapeHtml(m.id)}">Delete</button>
      </div>
    </div>`
    )
    .join('');

  list.querySelectorAll('[data-mem-del]').forEach((b) =>
    b.addEventListener('click', () => send(MSG_TYPE.DELETE_MEMORY, { id: b.getAttribute('data-mem-del') }))
  );
}

function renderAuditLog(log) {
  const list = $('audit-list');
  if (!log.length) {
    list.innerHTML = '<p class="hint">No policy events recorded yet.</p>';
    return;
  }
  list.innerHTML = log
    .slice(0, 20)
    .map(
      (a) => `
    <div class="list-item">
      <div class="list-item-top">
        <strong>${escapeHtml(a.actionType || 'action')} (${escapeHtml(a.decision)})</strong>
        <span class="risk-badge ${escapeHtml(a.riskLevel)}">${escapeHtml(a.riskLevel)}</span>
      </div>
      <div class="hint" style="margin:0;">${escapeHtml(a.domain || '—')} · ${escapeHtml(a.reason)}</div>
    </div>`
    )
    .join('');
}

function renderHistory(history) {
  const q = ($('chat-search').value || '').trim().toLowerCase();
  const filtered = q ? history.filter((h) => (h.goal || '').toLowerCase().includes(q) || (h.finalAnswer || '').toLowerCase().includes(q)) : history;
  const list = $('history-list');
  if (!filtered.length) {
    list.innerHTML = '<p class="hint">No previous chats.</p>';
    return;
  }
  list.innerHTML = filtered
    .slice(0, 40)
    .map(
      (c) => `
    <div class="list-item">
      <div class="list-item-top">
        <strong>${escapeHtml((c.goal || '').slice(0, 70))}</strong>
        <span class="status-pill status-${escapeHtml(c.status)}">${escapeHtml(c.status)}</span>
      </div>
      <div class="hint" style="margin:0;">${c.stepCount || 0} steps · ${c.finishedAt ? new Date(c.finishedAt).toLocaleDateString() : ''}</div>
      <div class="form-footer">
        <button class="btn btn-xs btn-primary" data-chat-cont="${escapeHtml(c.id)}" data-goal="${escapeHtml(c.goal)}">Continue</button>
        <button class="btn btn-xs btn-danger-outline" data-chat-del="${escapeHtml(c.id)}">Delete</button>
      </div>
    </div>`
    )
    .join('');

  list.querySelectorAll('[data-chat-cont]').forEach((b) =>
    b.addEventListener('click', () => {
      continueChatId = b.getAttribute('data-chat-cont');
      $('continue-banner').classList.remove('hidden');
      $('continue-text').textContent = `Continuing: ${(b.getAttribute('data-goal') || '').slice(0, 40)}`;
      $('history-sheet').classList.add('hidden');
      $('prompt-input').focus();
    })
  );
  list.querySelectorAll('[data-chat-del]').forEach((b) =>
    b.addEventListener('click', () => send(MSG_TYPE.DELETE_CHAT, { chatId: b.getAttribute('data-chat-del') }))
  );
}

function populateProfile(profile) {
  const form = $('profile-form');
  for (const [k, v] of Object.entries(profile)) {
    if (k === 'customFields') continue;
    if (form.elements[k]) form.elements[k].value = v || '';
  }
  const customWrap = $('custom-fields');
  customWrap.innerHTML = '';
  for (const f of profile.customFields || []) {
    addCustomFieldRow(f.label, f.value);
  }
}

function addCustomFieldRow(label = '', value = '') {
  const row = document.createElement('div');
  row.className = 'field-grid';
  row.style.marginBottom = '6px';
  row.innerHTML = `<input type="text" class="cf-label" placeholder="Label" value="${escapeHtml(label)}" /><input type="text" class="cf-value" placeholder="Value" value="${escapeHtml(value)}" />`;
  $('custom-fields').appendChild(row);
}

function populateSettings(settings) {
  const sel = $('provider-select');
  if (!sel.options.length) {
    for (const p of Object.values(API_PROVIDERS)) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.label;
      sel.appendChild(opt);
    }
  }
  const form = $('settings-form');
  for (const [k, v] of Object.entries(settings)) {
    const el = form.elements[k];
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = Boolean(v);
    else el.value = v ?? '';
  }
  const isBackend = (settings.provider || 'gemini') === 'backend';
  $('backend-fields').classList.toggle('hidden', !isBackend);
  $('direct-api-fields').classList.toggle('hidden', isBackend);
}

// ---- Event Listeners ----
$('activity-toggle').addEventListener('click', () => $('activity-feed').classList.toggle('open'));

$('btn-answer').addEventListener('click', async () => {
  const agentId = appState?.parallelState?.focusId;
  const text = $('prompt-input').value.trim();
  if (text && agentId) {
    const reply = await send(MSG_TYPE.USER_REPLY, { text, agentId });
    if (reply?.ok) $('prompt-input').value = '';
  }
});

$('composer-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('prompt-input').value.trim();
  if (!text) return;
  $('prompt-input').value = '';

  const sched = $('monitor-select').value;
  const options =
    sched === 'auto'
      ? {}
      : sched === 'once'
      ? { recurring: false }
      : { recurring: true, intervalMinutes: Number(sched) };

  if ($('run-scope').value==='background') Object.assign(options,{backgroundOnly:true,noRoute:true,useActiveTab:false});
  if (attachedVideo) {
    options.media = attachedVideo;
    options.noSplit = true;
  }
  if (continueChatId) {
    const cid = continueChatId;
    continueChatId = null;
    $('continue-banner').classList.add('hidden');
    await send(MSG_TYPE.CONTINUE_CHAT, { chatId: cid, goal: text, options });
  } else {
    // One conversation: follow-ups go to the chat on screen (same task, same tab, full history).
    const result = await send('OPERATOR_CHAT', { text, options });
    if (!result?.ok) {
      $('media-state').textContent = result?.error || 'Task could not start.';
      $('prompt-input').value = text;
      return;
    }
  }
  attachedVideo = null;
  $('clip-source').value = '';
  $('media-state').textContent = '';
});

$('prompt-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('composer-form').dispatchEvent(new Event('submit'));
  } else if (e.key === 'Escape' && appState?.currentTask?.status === TASK_STATUS.RUNNING) {
    send(MSG_TYPE.STOP_TASK, { agentId: focusedAgentId() });
  }
});

document.querySelectorAll('.chip[data-prompt]').forEach((chip) => {
  chip.addEventListener('click', () => {
    $('prompt-input').value = chip.getAttribute('data-prompt') || '';
    $('composer-form').dispatchEvent(new Event('submit'));
  });
});

$('btn-queue').addEventListener('click', async () => {
  const text = $('prompt-input').value.trim();
  if (!text) return;
  $('prompt-input').value = '';
  const result=await send(MSG_TYPE.QUEUE_TASK,{goal:text,options:$('run-scope').value==='background'?{backgroundOnly:true,useActiveTab:false}:{useActiveTab:true}});
  if(!result?.ok)$('prompt-input').value=text;
});
$('btn-clear-queue').addEventListener('click', () => send(MSG_TYPE.CLEAR_QUEUE));
$('btn-continue-cancel').addEventListener('click', () => {
  continueChatId = null;
  $('continue-banner').classList.add('hidden');
});

const focusedAgentId = () => appState?.parallelState?.focusId || undefined;
$('btn-pause').addEventListener('click', () => send(MSG_TYPE.PAUSE_TASK, { agentId: focusedAgentId() }));
$('btn-resume').addEventListener('click', () => send(MSG_TYPE.RESUME_TASK, { agentId: focusedAgentId() }));
$('btn-stop').addEventListener('click', () => send(MSG_TYPE.STOP_TASK, { agentId: focusedAgentId() }));
$('btn-retry').addEventListener('click', () => send(MSG_TYPE.RETRY_TASK, { agentId: focusedAgentId() }));
$('btn-new-chat').addEventListener('click', async () => {
  continueChatId = null;
  $('continue-banner').classList.add('hidden');
  await send('OPERATOR_NEW_CHAT');
  $('prompt-input').focus();
});
function reviewCurrent(type) {
  const taskId = appState?.currentTask?.id;
  const agent = appState?.parallelState?.agents?.find(a => a.taskId === taskId);
  if (agent && taskId) return send(type, { agentId: agent.id, taskId });
}
$('btn-approve').addEventListener('click', () => reviewCurrent(MSG_TYPE.APPROVE_ACTION));
$('btn-reject').addEventListener('click', () => reviewCurrent(MSG_TYPE.REJECT_ACTION));

$('permission-mode-select')?.addEventListener('change', async (e) => {
  await send(MSG_TYPE.SET_PERMISSION_MODE, { mode: e.target.value });
});

// Prompts library
$('prompt-select').addEventListener('change', (e) => {
  const p = (appState?.prompts || []).find((x) => x.id === e.target.value);
  if (p) $('prompt-input').value = p.goal;
});
$('btn-save-prompt').addEventListener('click', () => {
  const goal = $('prompt-input').value.trim();
  if (goal) send(MSG_TYPE.SAVE_PROMPT, { name: goal.slice(0, 45), goal });
});
$('btn-delete-prompt').addEventListener('click', () => {
  const id = $('prompt-select').value;
  if (id) send(MSG_TYPE.DELETE_PROMPT, { id });
});

// Export JSON result
$('btn-export-json').addEventListener('click', () => {
  const data = appState?.currentTask?.extractedData || appState?.currentTask;
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `operator-result-${Date.now()}.json`;
  a.click();
});

// Dots creation
$('btn-toggle-new-dot').addEventListener('click', () => $('dot-form').classList.toggle('hidden'));
$('btn-cancel-dot').addEventListener('click', () => $('dot-form').classList.add('hidden'));
$('dot-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  await send(MSG_TYPE.ADD_DOT, {
    dot: {
      name: fd.get('name'),
      instructions: fd.get('instructions'),
      schedule: fd.get('schedule'),
      permissions: fd.get('permissions'),
    },
  });
  e.target.reset();
  $('dot-form').classList.add('hidden');
});

// Watches
$('watch-mode').addEventListener('change', (e) => {
  $('watch-pattern-row').classList.toggle('hidden', e.target.value === 'change');
});
$('watch-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  await send(MSG_TYPE.ADD_WATCH, {
    watch: {
      label: fd.get('label') || 'Page watch',
      mode: fd.get('mode'),
      pattern: fd.get('pattern'),
      selector: fd.get('selector'),
      intervalSec: Number(fd.get('intervalSec')) || 15,
      autoReload: Boolean(fd.get('autoReload')),
      stopAfterTrigger: Boolean(fd.get('stopAfterTrigger')),
      onTriggerGoal: fd.get('onTriggerGoal'),
    },
  });
  $('watch-save-msg').textContent = 'Watching tab!';
  setTimeout(() => ($('watch-save-msg').textContent = ''), 2500);
});

// Memory
document.querySelectorAll('.filter-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    currentMemoryFilter = btn.getAttribute('data-mtype') || 'all';
    document.querySelectorAll('.filter-pill').forEach((b) => b.classList.toggle('active', b === btn));
    renderMemories(appState?.memories || []);
  });
});
$('btn-add-memory').addEventListener('click', async () => {
  const text = $('memory-input').value.trim();
  if (!text) return;
  $('memory-input').value = '';
  await send(MSG_TYPE.ADD_MEMORY, { text, memoryType: $('memory-type-select').value });
});
$('btn-clear-memory').addEventListener('click', () => send(MSG_TYPE.CLEAR_MEMORY));
$('btn-clear-audit').addEventListener('click', () => send(MSG_TYPE.CLEAR_AUDIT_LOG));

for (const formId of ['profile-form','settings-form']) {
  $(formId).addEventListener('input', () => { $(formId).dataset.dirty = 'true'; });
}

// Profile
$('btn-add-field').addEventListener('click', () => addCustomFieldRow());
$('profile-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const profile = {};
  for (const [k, v] of fd.entries()) profile[k] = v;
  const labels = Array.from(document.querySelectorAll('.cf-label')).map((el) => el.value.trim());
  const values = Array.from(document.querySelectorAll('.cf-value')).map((el) => el.value.trim());
  profile.customFields = labels.map((label, i) => ({ label, value: values[i] || '' })).filter((f) => f.label && f.value);
  const saved = await send(MSG_TYPE.SAVE_PROFILE, { profile });
  if (!saved?.ok) { $('profile-save-msg').textContent = saved?.error || 'Profile save failed.'; return; }
  delete $('profile-form').dataset.dirty;
  $('profile-save-msg').textContent = 'Saved';
  setTimeout(() => ($('profile-save-msg').textContent = ''), 2000);
});

// Backup
$('btn-export-all').addEventListener('click', async () => {
  const res = await send(MSG_TYPE.EXPORT_DATA);
  if (!res?.ok) return;
  const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `operator-v3-backup-${Date.now()}.json`;
  a.click();
});
$('btn-import-all').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const data = JSON.parse(await file.text());
  await send(MSG_TYPE.IMPORT_DATA, { data });
  $('backup-msg').textContent = 'Imported!';
  setTimeout(() => ($('backup-msg').textContent = ''), 2500);
});

// History search & clear
$('chat-search').addEventListener('input', () => renderHistory(appState?.taskHistory || []));
$('btn-clear-history').addEventListener('click', () => send(MSG_TYPE.CLEAR_HISTORY));

// Settings
$('provider-select').addEventListener('change', (e) => {
  const meta = API_PROVIDERS[e.target.value];
  const form = $('settings-form');
  if (meta) {
    form.elements.apiModel.value = meta.defaultModel;
    form.elements.apiBaseUrl.value = meta.defaultBaseUrl;
  }
  const isBackend = e.target.value === 'backend';
  $('backend-fields').classList.toggle('hidden', !isBackend);
  $('direct-api-fields').classList.toggle('hidden', isBackend);
});

function readSettingsForm() {
  const form = $('settings-form');
  const next = { ...(appState?.settings || {}) };
  for (const el of Array.from(form.elements)) {
    if (!el.name) continue;
    next[el.name] = el.type === 'checkbox' ? el.checked : el.value;
  }
  return next;
}

$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const saved = await send(MSG_TYPE.SAVE_SETTINGS, { settings: readSettingsForm() });
  if (!saved?.ok) { $('settings-save-msg').textContent = saved?.error || 'Settings save failed.'; return; }
  delete $('settings-form').dataset.dirty;
  $('settings-save-msg').textContent = 'Settings saved';
  checkConnection();
  setTimeout(() => ($('settings-save-msg').textContent = ''), 2000);
});

$('btn-test-backend').addEventListener('click', async () => {
  $('settings-save-msg').textContent = 'Testing…';
  try {
    const res = await send(MSG_TYPE.TEST_CONNECTION, { settings: readSettingsForm() });
    if (res?.ok && res.health?.geminiConfigured !== false) {
      $('settings-save-msg').textContent = `Connected: ${res.health.provider || 'Backend'} (${res.health.model || 'OK'})`;
    } else {
      $('settings-save-msg').textContent = 'No API key configured yet.';
    }
  } catch (err) {
    $('settings-save-msg').textContent = err?.message || 'Connection failed';
  }
});

$('btn-test-notify').addEventListener('click', () => send(MSG_TYPE.TEST_NOTIFICATION));

// Onboarding
$('btn-onboard-done').addEventListener('click', async () => {
  $('onboarding-modal').classList.add('hidden');
  await send(MSG_TYPE.COMPLETE_ONBOARDING);
});
$('btn-onboard-settings').addEventListener('click', async () => {
  $('onboarding-modal').classList.add('hidden');
  await send(MSG_TYPE.COMPLETE_ONBOARDING);
  $('settings-sheet').classList.remove('hidden');
});
$('btn-replay-onboarding').addEventListener('click', () => {
  $('settings-sheet').classList.add('hidden');
  $('onboarding-modal').classList.remove('hidden');
});

// Voice input
$('btn-mic').addEventListener('click', () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  const rec = new SR();
  rec.lang = 'en-US';
  $('btn-mic').classList.add('listening');
  rec.onresult = (ev) => {
    $('prompt-input').value = ev.results?.[0]?.[0]?.transcript || '';
  };
  rec.onend = () => $('btn-mic').classList.remove('listening');
  rec.start();
});

async function checkConnection() {
  const el = $('backend-status');
  try {
    const res = await send(MSG_TYPE.CHECK_BACKEND);
    if (res?.ok && res.health?.geminiConfigured !== false) {
      el.textContent = `${res.health.model || 'AI'} · Connected`;
      el.className = 'brand-sub online';
    } else {
      el.textContent = 'Set API key in Settings';
      el.className = 'brand-sub offline';
    }
  } catch {
    el.textContent = 'Offline · Check Settings';
    el.className = 'brand-sub offline';
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === MSG_TYPE.STATE_UPDATED && msg.state) {
    renderState(msg.state);
  }
});

(async () => {
  const res = await send(MSG_TYPE.GET_STATE);
  if (res?.ok) renderState(res.state);
  checkConnection();
})();


let lastParsedDoc = null;

function renderTrustedDomains(allowedStr) {
  const wrap = $('trusted-domains-chips');
  if (!wrap) return;
  const domains = String(allowedStr || '')
    .split(/[,\n]+/)
    .map((d) => d.trim())
    .filter(Boolean);
  if (!domains.length) {
    wrap.innerHTML = '<span class="hint" style="margin:0;">No trusted domains yet.</span>';
    return;
  }
  wrap.innerHTML = domains
    .map(
      (d) => `<span class="filter-pill" style="display:inline-flex;align-items:center;gap:4px;">${escapeHtml(d)} <button type="button" data-revoke-domain="${escapeHtml(d)}" style="border:none;background:none;color:inherit;cursor:pointer;padding:0;font-weight:700;">×</button></span>`
    )
    .join('');
  wrap.querySelectorAll('[data-revoke-domain]').forEach((b) =>
    b.addEventListener('click', () => send(MSG_TYPE.REVOKE_TRUSTED_DOMAIN, { domain: b.getAttribute('data-revoke-domain') }))
  );
}

$('btn-trust-current-site')?.addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.url) return;
  try {
    const host = new URL(tab.url).hostname;
    if (host) await send(MSG_TYPE.ADD_TRUSTED_DOMAIN, { domain: host });
  } catch {}
});

function renderCanvas(canvasData) {
  const statusEl = $('canvas-sync-status');
  if (statusEl) {
    statusEl.textContent = canvasData?.syncedAt
      ? `Synced ${new Date(canvasData.syncedAt).toLocaleString()} · ${(canvasData.courses || []).length} courses`
      : 'Not synced yet · Log in at canvas.polyu.edu.hk first';
  }

  const coursesEl = $('canvas-courses-list');
  if (coursesEl) {
    const courses = canvasData?.courses || [];
    coursesEl.innerHTML = courses.length
      ? courses
          .map(
            (c) => `<div class="list-item"><div class="list-item-top"><strong>${escapeHtml(c.code || c.name)}</strong><span class="hint" style="margin:0;">${escapeHtml(c.term || '')}</span></div><div class="hint" style="margin:0;">${escapeHtml(c.name)}</div></div>`
          )
          .join('')
      : '<p class="hint">Click Sync Canvas to load your PolyU courses.</p>';
  }

  const assignEl = $('canvas-assignments-list');
  if (assignEl) {
    const list = canvasData?.assignments || [];
    if (!list.length) {
      assignEl.innerHTML = '<p class="hint">No assignments loaded yet.</p>';
      return;
    }
    assignEl.innerHTML = list
      .slice(0, 20)
      .map(
        (a) => `
      <div class="list-item">
        <div class="list-item-top">
          <strong>${escapeHtml(a.title)}</strong>
          <span class="hint" style="margin:0;">${a.dueAt ? new Date(a.dueAt).toLocaleDateString() : 'No due date'}</span>
        </div>
        <div class="hint" style="margin:0;">${escapeHtml(a.courseName || '')}</div>
        <div class="form-footer" style="margin-top:4px;">
          <select class="compact-select" data-assign-status="${escapeHtml(a.id)}">
            <option value="todo" ${a.status === 'todo' ? 'selected' : ''}>To Do</option>
            <option value="in_progress" ${a.status === 'in_progress' ? 'selected' : ''}>In Progress</option>
            <option value="submitted" ${a.status === 'submitted' ? 'selected' : ''}>Submitted</option>
            <option value="graded" ${a.status === 'graded' ? 'selected' : ''}>Graded</option>
          </select>
          <button type="button" class="btn btn-xs btn-primary" data-assign-help="${escapeHtml(a.id)}">Ask AI</button>
        </div>
      </div>`
      )
      .join('');

    assignEl.querySelectorAll('[data-assign-status]').forEach((sel) =>
      sel.addEventListener('change', () =>
        send(MSG_TYPE.UPDATE_ASSIGNMENT_STATUS, { assignmentId: sel.getAttribute('data-assign-status'), status: sel.value })
      )
    );
    assignEl.querySelectorAll('[data-assign-help]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const a = list.find((x) => x.id === btn.getAttribute('data-assign-help'));
        if (!a) return;
        $('prompt-input').value = `Help me understand and plan my PolyU assignment "${a.title}" (${a.courseName}). Due: ${a.dueAt || 'N/A'}. Instructions: ${(a.instructions || '').slice(0, 800)}`;
        document.querySelector('.seg-tab[data-tab="agent"]').click();
        $('prompt-input').focus();
      })
    );
  }
}

$('btn-sync-canvas')?.addEventListener('click', async () => {
  $('canvas-sync-status').textContent = 'Syncing with PolyU Canvas…';
  try {
    const res = await send(MSG_TYPE.SYNC_CANVAS);
    if (!res?.ok) $('canvas-sync-status').textContent = res?.error || 'Sync failed — log in at canvas.polyu.edu.hk first.';
  } catch (err) {
    $('canvas-sync-status').textContent = err?.message || 'Sync failed.';
  }
});

$('btn-upload-doc')?.addEventListener('click', () => $('doc-upload-input')?.click());
$('doc-upload-input')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  $('doc-parse-status').textContent = 'Parsing…';
  const buf = await file.arrayBuffer();
  const res = await send(MSG_TYPE.PARSE_FILE, { filename: file.name, bytes: Array.from(new Uint8Array(buf)) });
  if (res?.ok && res.parsed) {
    lastParsedDoc = res.parsed;
    $('doc-parse-status').textContent = 'Ready';
    $('doc-preview-box').classList.remove('hidden');
    $('doc-preview-title').textContent = res.parsed.filename;
    $('doc-preview-meta').textContent = res.parsed.summary;
    $('doc-preview-text').textContent = (res.parsed.text || '').slice(0, 1500);
  } else {
    $('doc-parse-status').textContent = res?.error || 'Could not parse file.';
  }
});

$('btn-ask-about-doc')?.addEventListener('click', () => {
  if (!lastParsedDoc) return;
  $('prompt-input').value = `Analyze this file (${lastParsedDoc.filename} — ${lastParsedDoc.summary}):

${(lastParsedDoc.text || '').slice(0, 4000)}`;
  document.querySelector('.seg-tab[data-tab="agent"]').click();
  $('prompt-input').focus();
});


const ACTIVE_STATES = new Set(['running', 'paused', 'waiting_approval', 'waiting_user_input']);
const STATUS_LABEL = {
  running: 'Working', paused: 'Paused', waiting_approval: 'Needs approval', waiting_user_input: 'Needs you',
  monitoring: 'Monitoring', completed: 'Done', failed: 'Failed', stopped: 'Stopped', idle: 'Idle',
};
const STATUS_CLASS = {
  running: 'running', paused: 'idle', waiting_approval: 'warn', waiting_user_input: 'warn',
  monitoring: 'running', completed: 'completed', failed: 'failed', stopped: 'idle',
};

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function renderAgentStrip(ps) {
  const strip = $('agent-strip');
  if (!strip) return;
  const agents = (ps.agents || []).filter((a) => ACTIVE_STATES.has(a.status) || a.status === 'monitoring' || a.focused);
  strip.classList.toggle('hidden', (ps.agents || []).length < 2);
  if ((ps.agents || []).length < 2) { strip.innerHTML = ''; return; }
  strip.innerHTML = agents
    .map((a) => `<button type="button" class="agent-chip ${a.focused ? 'focused' : ''} st-${STATUS_CLASS[a.status] || 'idle'}" data-focus-agent="${escapeHtml(a.id)}" title="${escapeHtml(a.goal)}">
        <span class="agent-chip-dot"></span><span class="agent-chip-text">${escapeHtml(a.goal.slice(0, 22))}</span></button>`)
    .join('');
  strip.querySelectorAll('[data-focus-agent]').forEach((b) =>
    b.addEventListener('click', () => send(MSG_TYPE.FOCUS_AGENT, { agentId: b.getAttribute('data-focus-agent') }))
  );
}

function renderProjects(list) {
  const el = $('projects-list');
  if (!el) return;
  const colour = { completed: 'completed', running: 'running', ready: 'running', pending: 'idle', failed: 'failed', blocked: 'failed', cancelled: 'idle' };
  el.innerHTML = (list || [])
    .map((p) => `<div class="apple-card agent-card st-${colour[p.status] || 'idle'}">
      <div class="list-item-top"><strong>${escapeHtml(p.title || 'Project')}</strong><span class="status-pill status-${colour[p.status] || 'idle'}">${escapeHtml(p.status)}</span></div>
      <div class="project-nodes">${p.nodes.map((n) => `<span class="agent-chip st-${colour[n.status] || 'idle'}" title="${escapeHtml(n.error || n.status)}"><span class="agent-chip-dot"></span>${escapeHtml(n.role)}${n.attempts > 1 ? ` ×${n.attempts}` : ''}</span>`).join('<span class="hint" style="margin:0 2px;">→</span>')}</div>
      ${p.deliverables.map((d) => `<div class="agent-result">${escapeHtml(d.text || '')}</div>`).join('')}
      <div class="form-footer">
        ${['running'].includes(p.status) ? `<button type="button" class="btn btn-xs btn-danger-outline" data-p-cancel="${escapeHtml(p.id)}">Cancel</button>` : `<button type="button" class="btn btn-xs btn-secondary" data-p-dismiss="${escapeHtml(p.id)}">Dismiss</button>`}
      </div></div>`)
    .join('');
  el.querySelectorAll('[data-p-cancel]').forEach((b) => b.addEventListener('click', () => send('OPERATOR_CANCEL_PROJECT', { id: b.getAttribute('data-p-cancel') })));
  el.querySelectorAll('[data-p-dismiss]').forEach((b) => b.addEventListener('click', () => send('OPERATOR_DISMISS_PROJECT', { id: b.getAttribute('data-p-dismiss') })));
}
$('project-kind').onchange=()=>{
  const kind=$('project-kind').value;
  $('workflow-path').textContent=kind==='research'?'Research → Analysis → Writing → Review':workflow(kind,'preview').nodes.map(n=>n.role).join(' → ').replace(' → ',' + ');
};
$('project-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const topic = $('project-topic').value.trim();
  if (!topic) return;
  const kind=$('project-kind').value;
  const result=await send('OPERATOR_CREATE_PROJECT',kind==='research'?{topic}:{spec:workflow(kind,topic),draftOnly:true});
  if(result?.ok)$('project-topic').value='';
  else $('workflow-path').textContent=result?.error||'Unable to start project';
});

function renderParallelState(ps) {
  const agents = ps.agents || [];
  const active = ps.active || 0;
  const badge = $('parallel-active-badge');
  if (badge) {
    badge.textContent = String(active);
    badge.classList.toggle('attn', (ps.needsAttention || 0) > 0);
  }
  const sum = $('parallel-summary');
  if (sum) sum.textContent = `${active} of ${ps.maxWorkers || 6} agents working${ps.needsAttention ? ` · ${ps.needsAttention} need you` : ''}${ps.failed ? ` · ${ps.failed} failed` : ''}`;
  renderAgentStrip(ps);

  const attn = $('attention-banner');
  if (attn) {
    attn.classList.toggle('hidden', !ps.needsAttention);
    attn.textContent = ps.needsAttention ? `${ps.needsAttention} agent${ps.needsAttention > 1 ? 's' : ''} waiting for you` : '';
  }
  const dismissBtn = $('btn-dismiss-finished');
  if (dismissBtn) dismissBtn.classList.toggle('hidden', !agents.some((a) => ['completed', 'failed', 'stopped'].includes(a.status)));

  const list = $('parallel-tasks-list');
  if (!list) return;
  if (!agents.length) {
    list.innerHTML = '<p class="hint">No agents yet. Describe several tasks above (one per line, or separated by commas) and each one gets its own agent and browser tab.</p>';
  } else {
    // Keep a half-typed reply while the board re-renders.
    const drafts = {};
    list.querySelectorAll('[data-reply-input]').forEach((i) => { if (i.value) drafts[i.getAttribute('data-reply-input')] = i.value; });
    list.innerHTML = agents.map(agentCard).join('');
    list.querySelectorAll('[data-reply-input]').forEach((i) => { const d = drafts[i.getAttribute('data-reply-input')]; if (d) i.value = d; });
    const bind = (attr, fn) => list.querySelectorAll(`[${attr}]`).forEach((b) => b.addEventListener('click', () => fn(b.getAttribute(attr))));
    bind('data-a-pause', (id) => send(MSG_TYPE.PAUSE_TASK, { agentId: id }));
    bind('data-a-resume', (id) => send(MSG_TYPE.RESUME_TASK, { agentId: id }));
    bind('data-a-stop', (id) => send(MSG_TYPE.STOP_TASK, { agentId: id }));
    bind('data-a-retry', (id) => send(MSG_TYPE.RETRY_TASK, { agentId: id }));
    bind('data-a-approve', (id) => send(MSG_TYPE.APPROVE_ACTION, { agentId: id }));
    bind('data-a-reject', (id) => send(MSG_TYPE.REJECT_ACTION, { agentId: id, reason: 'Rejected from the agent board.' }));
    bind('data-a-dismiss', (id) => send(MSG_TYPE.DISMISS_AGENT, { agentId: id }));
    bind('data-a-allow', (origin) => send('OPERATOR_BRIDGE_SITE', { action: 'grant', url: origin }));
    bind('data-a-open', async (id) => {
      await send(MSG_TYPE.FOCUS_AGENT, { agentId: id });
      document.querySelector('.seg-tab[data-tab="agent"]')?.click();
    });
    bind('data-a-reply', (id) => {
      const input = list.querySelector(`[data-reply-input="${CSS.escape(id)}"]`);
      const text = input?.value.trim();
      if (text) { input.value = ''; send(MSG_TYPE.USER_REPLY, { agentId: id, text }); }
    });
  }

  const q = $('parallel-queue');
  const queue = (appState?.queue) || [];
  if (q) {
    q.classList.toggle('hidden', !queue.length);
    q.innerHTML = queue.length
      ? `<div class="section-header"><strong>Waiting for a free slot (${queue.length})</strong></div>` +
        queue.map((item) => `<div class="queue-row"><span>${escapeHtml(String(item.goal).slice(0, 80))}</span>
          <span><button type="button" class="btn btn-xs btn-secondary" data-q-boost="${escapeHtml(item.id)}">Next</button>
          <button type="button" class="btn btn-xs btn-danger-outline" data-q-remove="${escapeHtml(item.id)}">Remove</button></span></div>`).join('')
      : '';
    q.querySelectorAll('[data-q-boost]').forEach((b) => b.addEventListener('click', () => send(MSG_TYPE.BOOST_PARALLEL_TASK, { id: b.getAttribute('data-q-boost') })));
    q.querySelectorAll('[data-q-remove]').forEach((b) => b.addEventListener('click', () => send(MSG_TYPE.REMOVE_QUEUED, { id: b.getAttribute('data-q-remove') })));
  }
}

function agentCard(a) {
  const id = escapeHtml(a.id);
  const st = a.status;
  const isActive = ACTIVE_STATES.has(st) || st === 'monitoring';
  const host = hostOf(a.url);
  const fromApp = a.origin === 'operator';
  let body = '';
  if (st === 'waiting_approval' && a.pendingApproval?.authority === 'operator') {
    // A task from the Operator app is approved there (its policy, a standing rule, or you in the
    // app); declining works from here too.
    body = `<div class="agent-ask"><strong>Waiting for approval in Operator</strong><div>${escapeHtml(a.pendingApproval.reason || 'Confirm this action.')}</div>${a.pendingApproval.target ? `<div class="hint">${escapeHtml(a.pendingApproval.target)}</div>` : ''}
      <div class="form-footer"><button type="button" class="btn btn-xs btn-danger-outline" data-a-reject="${id}">Decline</button></div></div>`;
  } else if (st === 'waiting_approval' && a.pendingApproval) {
    body = `<div class="agent-ask"><strong>Approval needed</strong><div>${escapeHtml(a.pendingApproval.reason || 'Confirm this action.')}</div>${a.pendingApproval.target ? `<div class="hint">${escapeHtml(a.pendingApproval.target)}</div>` : ''}
      <div class="form-footer"><button type="button" class="btn btn-xs btn-primary" data-a-approve="${id}">Approve</button>
      <button type="button" class="btn btn-xs btn-danger-outline" data-a-reject="${id}">Reject</button></div></div>`;
  } else if (st === 'waiting_user_input' && a.pendingSite) {
    body = `<div class="agent-ask"><strong>${escapeHtml(a.pendingQuestion || 'Allow this site for Operator to continue.')}</strong>
      <div class="form-footer"><button type="button" class="btn btn-xs btn-primary" data-a-allow="${escapeHtml(a.pendingSite.origin)}">Allow ${escapeHtml(hostOf(a.pendingSite.origin) || a.pendingSite.origin)}</button></div></div>`;
  } else if (st === 'waiting_user_input') {
    body = `<div class="agent-ask"><strong>${escapeHtml(a.pendingQuestion || 'Waiting for your reply')}</strong>
      <div class="agent-reply"><input type="text" data-reply-input="${id}" placeholder="Reply…" /><button type="button" class="btn btn-xs btn-primary" data-a-reply="${id}">Send</button></div></div>`;
  } else if (st === 'completed' && a.finalAnswer) {
    body = `<div class="agent-result">${escapeHtml(a.finalAnswer)}</div>`;
  } else if (st === 'failed' && a.error) {
    body = `<div class="agent-result err">${escapeHtml(a.error)}</div>`;
  } else if (isActive) {
    body = `<div class="hint" style="margin:0;">${escapeHtml(a.detail || a.lastLog || '')}</div>`;
  }
  return `<div class="apple-card agent-card ${a.focused ? 'focused' : ''} st-${STATUS_CLASS[st] || 'idle'}">
    <div class="list-item-top">
      <span class="status-pill status-${STATUS_CLASS[st] === 'warn' ? 'running' : STATUS_CLASS[st] || 'idle'}">${escapeHtml(st === 'running' && a.phase === 'retrying' ? 'Retrying' : STATUS_LABEL[st] || st)}</span>
      <span class="hint" style="margin:0;">${fromApp ? 'From the Operator app · ' : ''}${a.steps} steps${host ? ` · ${escapeHtml(host)}` : ''}${a.model?.via === 'app' ? ' · Operator\'s models' : ''}</span>
    </div>
    <div class="agent-goal">${escapeHtml(a.goal)}</div>
    ${body}
    <div class="form-footer">
      <button type="button" class="btn btn-xs btn-secondary" data-a-open="${id}">Open chat</button>
      ${st === 'running' ? `<button type="button" class="btn btn-xs btn-secondary" data-a-pause="${id}">Pause</button>` : ''}
      ${st === 'paused' ? `<button type="button" class="btn btn-xs btn-primary" data-a-resume="${id}">Resume</button>` : ''}
      ${isActive ? `<button type="button" class="btn btn-xs btn-danger-outline" data-a-stop="${id}">Stop</button>` : ''}
      ${st === 'failed' || st === 'stopped' ? `<button type="button" class="btn btn-xs btn-primary" data-a-retry="${id}">Retry</button>` : ''}
      ${!isActive ? `<button type="button" class="btn btn-xs btn-secondary" data-a-dismiss="${id}">Dismiss</button>` : ''}
    </div>
  </div>`;
}

$('parallel-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('parallel-input').value.trim();
  if (!text) return;
  $('parallel-input').value = '';
  await send(MSG_TYPE.RUN_PARALLEL, { instruction: text });
});

$('btn-preset-6')?.addEventListener('click', () => {
  $('parallel-input').value = 'Research the best laptops under $1000\nCompare flight prices Hong Kong to Tokyo next month\nSummarize today\'s top AI news\nCheck my PolyU Canvas for new assignments';
});
$('btn-dismiss-finished')?.addEventListener('click', () => send(MSG_TYPE.DISMISS_AGENT, {}));

$('btn-stop-all-parallel')?.addEventListener('click', () => send(MSG_TYPE.STOP_ALL_PARALLEL));


// Optional "debugger" permission: lets Operator send real (trusted) mouse input, which chess/game boards often require.
async function refreshPreciseStatus() {
  try {
    const granted = await chrome.permissions.contains({ permissions: ['debugger'] });
    const el = document.getElementById('precise-status');
    if (el) el.textContent = granted ? 'On' : 'Off';
  } catch { /* ignore */ }
}
document.getElementById('btn-enable-precise')?.addEventListener('click', async () => {
  try {
    await chrome.permissions.request({ permissions: ['debugger'] });
  } catch { /* user declined */ }
  refreshPreciseStatus();
});
refreshPreciseStatus();

for (const [id, type, status] of [
  ['connect-mail', 'OPERATOR_CONNECT_MAIL', 'Gmail search connected.'],
  ['disconnect-mail', 'OPERATOR_DISCONNECT_MAIL', 'Gmail search disconnected.'],
]) {
  $(id).onclick = async () => {
    const result = await send(type);
    $('mail-status').textContent = result?.ok ? status : result?.error || 'Connection failed.';
  };
}
chrome.storage.local.get('operator_mail_connected').then(state => {
  $('mail-status').textContent = state.operator_mail_connected ? 'Gmail search connected.' : 'Gmail search disconnected.';
});

async function showPairing() {
  const config = (await chrome.storage.local.get('operator_cloud')).operator_cloud;
  $('cloud-url').value = config?.url || '';
  $('cloud-jobs').checked = Boolean(config?.acceptJobs);
  $('cloud-status').textContent = config ? 'Paired to ' + config.url : 'Device is unpaired.';
}
for (const [id, connect] of [['cloud-connect',true],['cloud-disconnect',false]]) {
  $(id).onclick = async () => {
    const result = await send('OPERATOR_CLOUD_CONFIGURE',{ url: connect ? $('cloud-url').value : '', token: $('cloud-token').value, acceptJobs: $('cloud-jobs').checked });
    if (!result?.ok) { $('cloud-status').textContent = result?.error || 'Pairing failed.'; return; }
    $('cloud-token').value = '';
    await showPairing();
  };
}
showPairing();

const holdKey='operator_emergency_v10';
function showHold(on){
  $('hold-all').textContent=on?'Unlock':'Pause all';
  $('hold-all').classList.toggle('held',!!on);
  if(on)$('media-state').textContent='Automation paused. Unlock and resume tasks individually.';
  else if($('media-state').textContent.startsWith('Automation paused'))$('media-state').textContent='';
}
chrome.storage.local.get(holdKey).then(data=>showHold(data[holdKey]));
chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local'&&changes[holdKey])showHold(changes[holdKey].newValue);});
$('hold-all').onclick=async()=>{
  const on=!(await chrome.storage.local.get(holdKey))[holdKey];
  if(!on&&!confirm('Enable scheduled work and queued jobs again? Paused tasks still need individual resume.'))return;
  const result=await chrome.runtime.sendMessage({type:'OPERATOR_HOLD',on});
  if(!result?.ok)$('media-state').textContent=result?.error||'Could not change pause state.';
};
$('run-scope').onchange=()=>{
  $('media-state').textContent=$('run-scope').value==='background'?'Uses a new inactive tab. Include the site in your request.':'Uses the selected page, including live chat watches.';
};

$('save-preference').onclick=async()=>{
  const text=$('prompt-input').value.trim();
  if(!text){$('media-state').textContent='Type a preference in Chat first.';return;}
  if(!confirm('Remember this preference for future tasks? Relevant memories may be sent to your model. Do not save passwords or codes.'))return;
  const result=await send(MSG_TYPE.ADD_MEMORY,{text,memoryType:MEMORY_TYPES.PREFERENCES});
  if(result?.ok){$('prompt-input').value='';$('media-state').textContent='Saved. Edit or remove it in Memory.';}
};
