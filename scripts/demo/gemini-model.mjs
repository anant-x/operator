// The owner's own Gemini key for the live demo, with a hard limit on calls. Operator is pointed at
// this local relay with a placeholder key; the real key (from Operator's own keychain entry) stays
// in this process. The count is kept in a file, so the limit holds across runs.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveKey } from '../../packages/providers/keychain.js';

const API = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI = process.env.DEMO_MODEL || 'gemini-3.8-flash';
/** Asked when the first model hangs or is overloaded (Operator's own fallback order does this). */
const BACKUP = process.env.DEMO_BACKUP_MODEL || '';
const MODELS = [GEMINI, BACKUP].filter(Boolean);
const LIMIT = Number(process.env.DEMO_MAX_CALLS || 40);
const COUNT = process.env.DEMO_CALL_COUNT || join(tmpdir(), 'operator-demo-gemini-calls.json');

export async function startGeminiModel() {
  const key = await resolveKey('gemini', { env: process.env });
  if (!key) throw Error('Operator has no Gemini key saved.');
  let used = { calls: 0, input: 0, output: 0 };
  try { used = JSON.parse(readFileSync(COUNT, 'utf8')); } catch { /* first run */ }
  const calls = [];
  const server = createServer(async (req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body); };
    let body = '';
    for await (const d of req) body += d;
    const model = MODELS.find((m) => req.url === `/models/${m}:generateContent`);
    if (req.method !== 'POST' || !model) return send(404, '{"error":{"message":"Only the demo model is offered."}}');
    if (used.calls >= LIMIT) return send(403, JSON.stringify({ error: { message: `The demo's limit of ${LIMIT} calls is used up.` } }));
    used.calls++;
    writeFileSync(COUNT, JSON.stringify(used));
    const started = Date.now();
    try {
      const r = await fetch(API + req.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body, signal: AbortSignal.timeout(90000) });
      const text = await r.text();
      let j = {};
      try { j = JSON.parse(text); } catch { /* passed on as it is */ }
      used.input += j.usageMetadata?.promptTokenCount || 0;
      used.output += (j.usageMetadata?.candidatesTokenCount || 0) + (j.usageMetadata?.thoughtsTokenCount || 0);
      writeFileSync(COUNT, JSON.stringify(used));
      // What the model chose, for the log: the action only, as it answered it.
      const said = (j.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
      const step = /"action"\s*:\s*(\{[^{}]*\})/.exec(said)?.[1]?.replace(/\s+/g, ' ').slice(0, 300);
      console.log(`  ${new Date().toLocaleTimeString('en-GB')} call ${used.calls} of ${LIMIT}: ${r.ok ? step || said.slice(0, 120).replace(/\s+/g, ' ') : `refused, ${r.status}`}`);
      calls.push({ model, ms: Date.now() - started, status: r.status, step, ...(r.ok ? {} : { error: String(j.error?.message || '').slice(0, 300) }) });
      send(r.status, text);
    } catch (e) {
      calls.push({ model, ms: Date.now() - started, error: e.message });
      send(503, JSON.stringify({ error: { message: e.message } }));
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const only = MODELS.map((m) => ['gemini', m]);
  const off = Object.fromEntries(['anthropic', 'openai', 'deepseek', 'xai', 'openrouter', 'perplexity', 'mistral', 'claude-code', 'codex'].map((p) => [p, { enabled: false }]));
  return {
    name: MODELS.join(', backup '), calls, used, limit: LIMIT, keys: { GEMINI_API_KEY: 'placeholder-for-the-local-relay' },
    config: { ...off, gemini: { baseURL: `http://127.0.0.1:${server.address().port}`, model: GEMINI }, routes: Object.fromEntries(['reasoning', 'fast', 'vision', 'code', 'consult', 'verify', 'research'].map((r) => [r, only])) },
    close: () => { server.closeAllConnections(); server.close(); },
  };
}
