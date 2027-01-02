// A local OpenAI-compatible model server backed by the Codex command-line tool the owner is signed
// in to, so the demo and the benchmark run on a real model without an API key. Operator is not
// changed for it: it is configured as Operator's "local" model (localModelConfig below).
// Codex gets one question at a time, in an empty folder, read-only, without its tools or settings.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const MODEL = process.env.DEMO_MODEL || 'gpt-6.3-astra';

function ask(prompt, images) {
  const dir = mkdtempSync(join(tmpdir(), 'operator-codex-'));
  const out = join(dir, 'answer.txt');
  const files = images.map((b64, i) => { const f = join(dir, `${i}.img`); writeFileSync(f, Buffer.from(b64, 'base64')); return f; });
  return new Promise((resolve, reject) => {
    const args = ['exec', '--ignore-user-config', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--color', 'never', '--json',
      '--disable', 'shell_tool', '--disable', 'plugins', '--disable', 'apps', '-m', MODEL, '-c', 'model_reasoning_effort="low"', '-o', out, ...files.flatMap((f) => ['-i', f]), '-'];
    const child = spawn('codex', args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), 90000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      let text = '';
      try { text = readFileSync(out, 'utf8').trim(); } catch { /* no answer */ }
      const usage = stdout.split('\n').map((l) => { try { return JSON.parse(l).usage; } catch { return null; } }).filter(Boolean).at(-1) || {};
      if (code === 0 && text) resolve({ text, usage });
      else reject(Error(`codex exited with ${code}: ${(stdout.split('\n').filter((l) => /error|limit/i.test(l)).at(-1) || stderr).slice(-400)}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  }).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** Starts the server. `calls` records each answer's time and tokens, and failures. */
export async function startCodexModel() {
  const calls = [];
  const server = createServer(async (req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url.endsWith('/models')) return send(200, { data: [{ id: MODEL }] });
    let raw = '';
    for await (const d of req) raw += d;
    const { messages = [], tools = [] } = JSON.parse(raw);
    const images = [], turns = [];
    for (const m of messages) {
      const ps = Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content || '' }];
      for (const p of ps) if (p.type === 'image_url') images.push(p.image_url.url.split(',')[1]);
      const text = ps.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      const made = (m.tool_calls || []).map((c) => JSON.stringify({ tool: c.function.name, input: JSON.parse(c.function.arguments || '{}') })).join('\n');
      turns.push(`[${m.role}]\n${[text, made].filter(Boolean).join('\n')}`);
    }
    if (tools.length) {
      turns.push(`[tools]\n${tools.map((t) => JSON.stringify(t.function)).join('\n')}\nAnswer with exactly one JSON object and nothing else: {"tool": "<name>", "input": {…}}.`);
    } else turns.push('Answer the last message directly, in exactly the format the instructions ask for, and nothing else.');
    const started = Date.now();
    try {
      const { text, usage } = await ask(turns.join('\n\n'), images.slice(-1));
      calls.push({ ms: Date.now() - started, input: usage.input_tokens || 0, output: usage.output_tokens || 0 });
      let message = { role: 'assistant', content: text };
      if (tools.length) {
        try {
          const j = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
          if (j.tool) message = { role: 'assistant', content: null, tool_calls: [{ id: `call_${calls.length}`, type: 'function', function: { name: j.tool, arguments: JSON.stringify(j.input || {}) } }] };
        } catch { /* plain text: Operator handles it */ }
      }
      send(200, { model: MODEL, choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: usage.input_tokens || 0, completion_tokens: usage.output_tokens || 0 } });
    } catch (e) {
      calls.push({ ms: Date.now() - started, error: e.message });
      send(503, { error: { message: e.message } });
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, calls, close: () => { server.closeAllConnections(); server.close(); } };
}

/** Operator's providers.json for this model only: the owner's own provider keys stay unused. */
export function localModelConfig(url) {
  const only = [['local', MODEL]];
  const off = Object.fromEntries(['anthropic', 'openai', 'gemini', 'deepseek', 'xai', 'openrouter', 'perplexity', 'mistral', 'claude-code', 'codex'].map((p) => [p, { enabled: false }]));
  return { ...off, local: { baseURL: url, model: MODEL, images: true }, routes: Object.fromEntries(['reasoning', 'fast', 'vision', 'code', 'consult', 'verify', 'research', 'private'].map((r) => [r, only])) };
}
