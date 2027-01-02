// A stand-in for the live model, used only to rehearse the demo without spending calls. It answers in
// Gemini's format from a script and can write down what Operator asked (DEMO_STUB_LOG).
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';

export async function startStubModel(next) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const d of req) raw += d;
    if (!req.url.includes(':generateContent')) return res.writeHead(404).end('{}'); // as the live relay does
    const body = JSON.parse(raw || '{}');
    if (process.env.DEMO_STUB_LOG) appendFileSync(process.env.DEMO_STUB_LOG, `${JSON.stringify({ n: calls.length, body: JSON.parse(JSON.stringify(body, (k, v) => k === 'data' && String(v).length > 200 ? '<image>' : v)) })}\n`);
    calls.push({ ms: 0 });
    const answer = next(body, calls.length);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [answer.tool ? { functionCall: { name: answer.tool, args: answer.input } } : { text: answer.text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const name = 'stand-in', only = [['gemini', name]];
  const off = Object.fromEntries(['anthropic', 'openai', 'deepseek', 'xai', 'openrouter', 'perplexity', 'mistral', 'claude-code', 'codex'].map((p) => [p, { enabled: false }]));
  return { name, calls, used: null, keys: { GEMINI_API_KEY: 'placeholder' },
    config: { ...off, gemini: { baseURL: `http://127.0.0.1:${server.address().port}`, model: name }, routes: Object.fromEntries(['reasoning', 'fast', 'vision', 'code', 'consult', 'verify', 'research'].map((r) => [r, only])) },
    close: () => { server.closeAllConnections(); server.close(); } };
}
