const el = id => document.getElementById(id);
let token = '', timer, requestId;
async function api(path, body, key) {
  const res = await fetch('/api/v1/' + path,{ method:body ? 'POST':'GET',cache:'no-store',
    headers:{ Authorization:'Bearer ' + token,'Content-Type':'application/json',...(key ? {'Idempotency-Key':key}:{}) },
    body:body ? JSON.stringify(body):undefined });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error || 'Request failed');
  return result;
}
async function refresh() {
  const session = token;
  const [tasks,jobs] = await Promise.all([api('agents'),api('jobs')]);
  if (!token || session !== token) return;
  const taskMap = new Map(tasks.tasks.map(t => [t.id,t]));
  const rows = jobs.jobs.map(j => {
    const t = taskMap.get(j.task_id);
    taskMap.delete(j.task_id);
    return { goal:j.goal, status:t?.status || j.status, detail:t?.result || t?.error || j.detail, time:j.created_at };
  });
  for (const t of taskMap.values()) rows.push({goal:t.goal,status:t.status,detail:t.result || t.error,time:t.createdAt});
  el('activity').replaceChildren(...rows.sort((a,b) => b.time-a.time).map(r => {
    const card = document.createElement('article');
    const title = document.createElement('strong');
    title.textContent = r.goal;
    const detail = document.createElement('p');
    detail.textContent = [r.status,r.detail].filter(Boolean).join('\n');
    card.append(title,detail);
    return card;
  }));
}
el('connect').onsubmit = async e => {
  e.preventDefault(); token = el('token').value.trim();
  try {
    const {devices} = await api('devices');
    el('devices').replaceChildren(...devices.map(d => new Option(d.name,d.id)));
    await refresh();
    el('connect').hidden = true; el('workspace').hidden = false; el('token').value = ''; el('status').textContent = '';
    clearInterval(timer); timer = setInterval(() => refresh().catch(e => el('status').textContent=e.message),5000);
  } catch(e) { token=''; el('status').textContent=e.message; }
};
el('job').oninput = () => { requestId = null; };
el('job').onsubmit = async e => {
  e.preventDefault(); const button = e.submitter; button.disabled = true;
  try {
    requestId ??= crypto.randomUUID();
    await api('jobs',{deviceId:el('devices').value,goal:el('goal').value},requestId);
    el('goal').value=''; requestId=null; el('status').textContent='Queued for the selected device.'; await refresh();
  } catch(e) { el('status').textContent=e.message; }
  finally {button.disabled=false;}
};
el('disconnect').onclick = () => { clearInterval(timer); token=''; location.reload(); };
