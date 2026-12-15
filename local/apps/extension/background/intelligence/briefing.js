// Derive follow-ups from local project and Canvas evidence, including changes while the panel was closed.
export function suggestions({ projects = [], assignments = [], dismissed = [] }, now = Date.now()) {
  const candidates = [];
  for (const a of assignments) {
    const due = Date.parse(a.dueAt);
    if (!Number.isFinite(due) || due < now || due > now + 7 * 86400000 || ['submitted','done','completed'].includes(a.status)) continue;
    candidates.push({ id:'deadline:' + a.id + ':' + due, priority:due, title:a.title || a.name,
      reason:'Due ' + new Date(due).toLocaleString(), goal:'Review the requirements of ' + (a.title || a.name) + ' and prepare a checklist. ' + (a.htmlUrl || a.url || '') });
  }
  for (const p of projects) {
    const failed = p.nodes.filter(n => n.status === 'failed');
    if (!failed.length) continue;
    candidates.push({ id:'project:' + p.id + ':' + failed.map(n => n.id+'-'+n.attempts).join(','),
      priority:now + 7 * 86400000, title:p.title, reason:'Project work needs follow-up.',
      goal:'Review the following failed project steps and return a recovery plan. Project: ' + p.title + '\n' +
        failed.map(n => n.role + ': ' + n.error).join('\n') });
  }
  return candidates.filter(c => !dismissed.includes(c.id)).sort((a,b) => a.priority-b.priority).slice(0,8);
}
