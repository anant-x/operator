// What the stand-in "decides" in a rehearsal: the plain route through each practice page.
export default (site) => (body, n) => {
  const system = JSON.stringify(body.systemInstruction || '');
  const text = body.contents.at(-1).parts.map((p) => p.text || '').join('\n');
  if (!system.includes('autonomous, general-purpose AI agent')) { console.log(`  call ${n}: check`); return { text: JSON.stringify({ complete: true, completed: true, achieved: true, verified: true, satisfied: true, confidence: 1, reason: 'The page shows it.', missing: [] }) }; }
  const state = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)), web = state.untrustedWebpageData;
  const url = state.trustedUserGoal.match(/http:\/\/\S+$/)[0], els = web.elements || [];
  const label = (e) => [e.text, e.label, e.name, e.placeholder].filter(Boolean).join(' ');
  const el = (re, not) => els.find((e) => re.test(label(e)) && !(not && not.test(label(e))));
  const act = (action, finalAnswer = '') => { console.log(`  call ${n}: ${action.type} ${action.operatorId || ''} ${action.text || ''}`); return { text: JSON.stringify({ thought: 'rehearsal', plan: [], action, requiresApproval: false, finalAnswer }) }; };
  const click = (e) => act({ type: 'click', operatorId: e.id });
  if (web.url !== url) return act({ type: 'navigate', url });
  if (url.endsWith('/portal')) return site.handedIn() ? act({ type: 'done' }, 'Your assignment was handed in.') : click(el(/提交/));
  if (url.endsWith('/forum')) {
    if (site.posts.some((p) => p.mine)) return act({ type: 'done' }, 'Your question is posted.');
    const steps = JSON.stringify(state.recentSteps || []);
    if (!steps.includes('When is the lab test?')) return act({ type: 'type', operatorId: els.find((e) => e.tag === 'input').id, text: 'When is the lab test?' });
    if (!steps.includes('Hi, when')) return act({ type: 'type', operatorId: els.find((e) => e.tag === 'textarea').id, text: 'Hi, when is it and which chapters does it cover?' });
    return click(el(/^post/i));
  }
  if (site.over()) return act({ type: 'done' }, `The game is over: ${site.over()}.`);
  for (const c of ['Centre', 'Top right', 'Bottom left', 'Top left', 'Bottom right', 'Middle left', 'Middle right', 'Top middle', 'Bottom middle']) { const e = el(new RegExp(`^${c}`)); if (e) return click(e); }
  return act({ type: 'wait', waitMs: 500 });
};
