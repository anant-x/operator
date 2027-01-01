// Claude Code and Codex as consultants: what they are given (no tools, an empty folder, no keys),
// how their answers are read, and that a same-vendor check is not called independent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { cliAdapter, cliArgs, findCli, flatten, parseOutput } from '../../packages/providers/cli.js';
import { createRouter, Router } from '../../packages/providers/index.js';

// A stand-in for each tool that reports what it was started with.
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const seen = { args, cwdEmpty: fs.readdirSync(process.cwd()).length === 0, keys: Object.keys(process.env).filter((k) => /KEY|TOKEN|SECRET/.test(k)), input };
  if (input.includes('FAIL')) { process.stderr.write('signed out'); process.exit(3); }
  if (args[0] === 'exec') {
    fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(seen));
    console.log(JSON.stringify({ type: 'thread.started' }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 30 } }));
  } else {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(seen), usage: { input_tokens: 90, output_tokens: 12, cache_read_input_tokens: 5 }, total_cost_usd: 0.01 }));
  }
});
`;

async function fakes(t) {
  const dir = await mkdtemp(join(tmpdir(), 'op-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['claude', 'codex']) { await writeFile(join(dir, name), FAKE); await chmod(join(dir, name), 0o755); }
  return dir;
}

test('Claude Code is asked with no tools, no MCP servers, no keys and an empty folder', async (t) => {
  const dir = await fakes(t);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ANTHROPIC_API_KEY: 'sk-ant-should-not-pass', GITHUB_TOKEN: 'ghp_x' };
  const a = cliAdapter({ name: 'claude-code', binary: join(dir, 'claude'), env });
  const r = await a.chat({ system: 'Be brief.', messages: [{ role: 'user', content: 'Is 7 prime?' }] });
  const seen = JSON.parse(r.text);
  assert.deepEqual(seen.args.slice(0, 7), ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence']);
  assert.equal(seen.cwdEmpty, true);
  assert.deepEqual(seen.keys, []);
  assert.equal(seen.input, 'Be brief.\n\nIs 7 prime?');
  assert.deepEqual(r.usage, { inputTokens: 90, outputTokens: 12, cacheReadTokens: 5 });
  assert.deepEqual(r.toolCalls, []);
  await assert.rejects(a.chat({ messages: [{ role: 'user', content: 'x' }], tools: [{ name: 'shell' }] }), /consultation only/);
  await assert.rejects(a.chat({ messages: [{ role: 'user', content: 'FAIL' }] }), /exited with 3: signed out/);
});

test('Codex runs read-only, and its answer and token counts are read back', async (t) => {
  const dir = await fakes(t);
  const a = cliAdapter({ name: 'codex', binary: join(dir, 'codex'), env: { PATH: process.env.PATH, HOME: process.env.HOME, OPENAI_API_KEY: 'sk-nope' } });
  const r = await a.chat({ model: 'gpt-5-codex', messages: [{ role: 'user', content: 'Review this plan' }, { role: 'assistant', content: 'Which plan?' }, { role: 'user', content: 'The migration' }] });
  const seen = JSON.parse(r.text);
  assert.deepEqual(seen.args.slice(0, 6), ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--color']);
  assert.ok(seen.args.includes('--model') && seen.args.includes('gpt-5-codex'));
  assert.equal(seen.args.at(-1), '-');
  assert.deepEqual(seen.keys, []);
  assert.match(seen.input, /User: Review this plan\n\nAssistant: Which plan\?\n\nUser: The migration/);
  assert.deepEqual(r.usage, { inputTokens: 120, outputTokens: 30, cacheReadTokens: 20 });
});

test('outputs that are errors are reported, not treated as answers', () => {
  assert.throws(() => parseOutput('claude-code', '{"type":"result","subtype":"error_max_turns","is_error":true,"result":"limit"}'), /Claude Code: limit/);
  assert.throws(() => parseOutput('claude-code', 'not json'), /not JSON/);
  assert.throws(() => parseOutput('codex', '{"type":"error","message":"not signed in"}\n', ''), /Codex: not signed in/);
  assert.throws(() => parseOutput('codex', '', ''), /no answer/);
  assert.equal(flatten('', [{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'image' }] }]), 'a\n[image omitted]');
  assert.throws(() => cliArgs('other'), /Unknown/);
});

test('the router uses them only when turned on, for consultation and checks without tools', async (t) => {
  const dir = await fakes(t);
  assert.equal(await findCli('claude-code', { env: { PATH: dir }, home: '/nonexistent' }), join(dir, 'claude'));
  // Not installed anywhere it looks (the machine running this may have the real one in /opt/homebrew/bin).
  const looked = [];
  assert.equal(await findCli('codex', { env: { PATH: '/nonexistent' }, home: '/nonexistent', exists: async (p) => { looked.push(p); return false; } }), null);
  assert.ok(looked.includes('/nonexistent/codex') && looked.includes('/opt/homebrew/bin/codex'), String(looked));
  // Only the tools' folder on PATH, as in a Mac app; node is found because it sits beside them here.
  await writeFile(join(dir, 'node'), `#!/bin/sh\nexec ${process.execPath} "$@"\n`); await chmod(join(dir, 'node'), 0o755);
  const env = { PATH: dir, HOME: '/nonexistent' };
  const off = await createRouter({ config: {}, env, keys: {} });
  assert.equal(off.providers['claude-code'], undefined, 'off unless turned on');
  const on = await createRouter({ config: { 'claude-code': { enabled: true }, codex: { enabled: true, model: 'gpt-5-codex' } }, env, keys: {} });
  assert.ok(on.providers['claude-code'] && on.providers.codex);
  assert.deepEqual(on.routes.consult.filter(([p]) => ['claude-code', 'codex'].includes(p)), [['claude-code', 'default'], ['codex', 'gpt-5-codex']]);
  assert.ok(on.routes.verify.some(([p]) => p === 'codex'));
  assert.ok(!on.routes.reasoning.some(([p]) => p === 'codex'), 'never given work with tools');
  const answer = await on.chat({ route: 'consult', messages: [{ role: 'user', content: 'second opinion?' }] });
  assert.equal(answer.costUsd, null, 'a subscription call has no per-call price');
});

test('a check by the same vendor is not counted as independent', async () => {
  const reply = (name) => ({ name, models: { m: { input: 1, output: 1 } }, chat: async () => ({ text: '{"verified": true, "reason": "ok"}', toolCalls: [], stopReason: 'end', usage: {}, model: 'm' }) });
  const sameOnly = new Router({ providers: { anthropic: { adapter: reply('anthropic') }, 'claude-code': { adapter: reply('claude-code'), vendor: 'anthropic', tools: false } },
    routes: { verify: [['claude-code', 'm'], ['anthropic', 'm']] } });
  const v = await sameOnly.verify({ goal: 'g', summary: 's', evidence: 'e', actor: 'anthropic' });
  assert.equal(v.independent, false);
  const mixed = new Router({ providers: { anthropic: { adapter: reply('anthropic') }, 'claude-code': { adapter: reply('claude-code'), vendor: 'anthropic', tools: false }, openai: { adapter: reply('openai') } },
    routes: { verify: [['claude-code', 'm'], ['openai', 'm']] } });
  const w = await mixed.verify({ goal: 'g', summary: 's', evidence: 'e', actor: 'anthropic' });
  assert.equal(w.provider, 'openai', 'skips the same vendor when another is available');
  assert.equal(w.independent, true);
});
