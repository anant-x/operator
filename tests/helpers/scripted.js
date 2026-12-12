// Scripted model providers for tests and benchmarks: the "model" is a function of the
// conversation, so runs are deterministic while the daemon, workers, journal, authorization,
// router and verification around it are real.
import { Router, textOf } from '../../packages/providers/index.js';

let seq = 0;
export const call = (name, input) => ({ id: `call_${++seq}`, name, input });
const toolText = (m) => m.content.map((c) => (typeof c.content === 'string' ? c.content : textOf(c.content))).join('\n');

/** What a scripted model sees: the task text, every tool result so far and the last one. */
export function view(req) {
  const results = req.messages.filter((m) => m.role === 'tool');
  const last = req.messages.at(-1);
  return {
    goal: textOf(req.messages[0].content).split('\n')[0],
    all: req.messages.map((m) => (m.role === 'tool' ? toolText(m) : textOf(m.content))).join('\n---\n'),
    step: results.length,
    lastText: last.role === 'tool' ? toolText(last) : textOf(last.content),
    system: String(req.system || ''),
    tools: (req.tools || []).map((t) => t.name),
  };
}

/** A model provider scripted as a function of the conversation. */
export function provider(name, decide) {
  const calls = [];
  return {
    calls, trust: 'personal',
    adapter: {
      name, models: { m: { input: 1, output: 5 } },
      async chat(req) {
        calls.push(req);
        const out = await decide(view(req), req);
        return { text: '', toolCalls: [], usage: { inputTokens: 300, outputTokens: 60 }, model: 'm', ...out, stopReason: out.toolCalls?.length ? 'tool_use' : 'end' };
      },
    },
  };
}

/** The independent checker: accepts only claims backed by real tool output. */
export const checker = (accept = (v) => /HTTP 200|exit 0|Wrote /.test(v.all)) => provider('beta', (v) => {
  if (v.system.includes('consulted')) return { text: JSON.stringify({ answer: 'n/a', confidence: 0.1, recommended_actions: [] }) };
  const ok = accept(v);
  return { text: JSON.stringify({ verified: ok, reason: ok ? 'the tool log shows it' : 'no evidence in the tool log' }) };
});

export const routerFor = (daemon, alpha, beta) => new Router({
  daemon,
  providers: { alpha, beta },
  routes: { reasoning: [['alpha', 'm']], code: [['alpha', 'm']], fast: [['alpha', 'm']], verify: [['beta', 'm'], ['alpha', 'm']], consult: [['beta', 'm']] },
});
