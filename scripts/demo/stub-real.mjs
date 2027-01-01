// The stand-in for a rehearsal on the real sites: a fixed route, no AI.
const LIST = 'Long weekends 2027 (rehearsal)';
const GUESS = ['water', 'gold', 'table', 'apple', 'silver', 'stone', 'tiger', 'glass', 'paper', 'copper'];
export default () => {
  let guesses = 0;
  return (body, n) => {
    const text = body.contents.at(-1).parts.map((p) => p.text || '').join('\n');
    if (!JSON.stringify(body.systemInstruction || '').includes('autonomous, general-purpose AI agent')) { console.log(`  call ${n}: check`); return { text: JSON.stringify({ complete: true, missing: '' }) }; }
    const state = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)), web = state.untrustedWebpageData, els = web.elements || [];
    const say = (e) => [e.text, e.label, e.name, e.placeholder, e.value].filter(Boolean).join(' ');
    const el = (re) => els.find((e) => re.test(say(e)));
    const act = (action, more = {}) => { console.log(`  ${new Date().toLocaleTimeString('en-GB')} call ${n}: ${action.type} ${action.operatorId || action.url || ''} ${(action.text || '').slice(0, 40)}`); return { text: JSON.stringify({ thought: 'rehearsal', plan: [], action, requiresApproval: false, finalAnswer: '', ...more }) }; };
    if (/Krillion/.test(state.trustedUserGoal)) {
      if (!web.url.startsWith('https://krillion.io')) return act({ type: 'navigate', url: 'https://krillion.io/' });
      const k = web.krillion || {};
      if (process.env.DEMO_PAGE_LOG) console.log('   ', JSON.stringify(k), els.map((e) => `${e.id}:${say(e).slice(0, 30)}`).join(' | ').slice(0, 500));
      if (guesses >= 14) return act({ type: 'done' }, { finalAnswer: 'Rehearsal over.' }); // never hammer a real site
      if (k.accepting && k.category) return act({ type: 'type', operatorId: k.answerId, text: GUESS[guesses++ % GUESS.length], pressEnter: true }, { action: { type: 'type', operatorId: k.answerId, text: GUESS[(guesses - 1) % GUESS.length], pressEnter: true, gamePrompt: k.category } });
      const go = el(/begin descent|descend|next|continue|got it/i);
      if (go) return act({ type: 'click', operatorId: go.id });
      return n > 60 ? act({ type: 'done' }, { finalAnswer: 'Rehearsal over.' }) : act({ type: 'wait', waitMs: 1500 });
    }
    const steps = JSON.stringify(state.recentSteps || []);
    if (web.url === 'about:blank') return act({ type: 'navigate', url: state.trustedUserGoal.match(/https:\/\/www\.gov\.hk\S+/)[0] });
    if (web.url.includes('gov.hk')) return act({ type: 'navigate', url: 'https://dpaste.com/' });
    if (!steps.includes(LIST)) return act({ type: 'type', operatorId: el(/content/i).id, text: LIST });
    if (!steps.includes('one year')) return act({ type: 'select', operatorId: (els.filter((e) => e.tag === 'select').at(-1)).id, text: 'one year' });
    return act({ type: 'click', operatorId: els.find((e) => e.tag === 'input' && e.type === 'submit').id });
  };
};
