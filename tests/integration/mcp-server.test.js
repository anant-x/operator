// Operator's MCP server as another AI tool would use it: a separate process over stdio, talking
// to a real operatord with the agent role.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { startDaemon, skipWithoutDaemon } from '../helpers/daemon.js';
import { mcpHandler } from '../../apps/core/mcpServer.js';

const SERVER = fileURLToPath(new URL('../../apps/core/mcpServer.js', import.meta.url));

function client(env, args = []) {
  const child = spawn(process.execPath, [SERVER, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let id = 0, err = '';
  child.stderr.on('data', (d) => { err += d; });
  createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id); });
  const request = (method, params) => new Promise((resolve, reject) => {
    const n = ++id;
    const timer = setTimeout(() => reject(Error(`no reply to ${method}: ${err}`)), 15000);
    waiting.set(n, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });
  const call = async (name, args) => {
    const m = await request('tools/call', { name, arguments: args });
    return { ...m.result, data: m.result.isError ? m.result.content[0].text : JSON.parse(m.result.content[0].text) };
  };
  return { child, request, call, notify: (method) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n') };
}

test('another AI tool can hand Operator work over MCP, without owner powers', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  const owner = await d.client('owner', 'owner');
  const mcp = client(d.env);
  t.after(async () => { mcp.child.kill(); await d.stop(); });

  const init = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ai-council', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'operator');
  mcp.notify('notifications/initialized');
  const { result: { tools } } = await mcp.request('tools/list', {});
  assert.deepEqual(tools.map((x) => x.name).sort(), ['operator_create_task', 'operator_status', 'operator_task_status', 'operator_wait_for_task']);

  // A task it creates is a normal task in the daemon, marked with where it came from.
  const made = await mcp.call('operator_create_task', { goal: 'Compare three note-taking apps for offline sync', kind: 'research', priority: 3 });
  assert.ok(!made.isError, made.data);
  const task = await owner.call('task.get', { id: made.data.id });
  assert.equal(task.source, 'mcp:ai-council');
  assert.deepEqual(task.tags, ['mcp']);
  assert.equal(task.kind, 'research');
  const status = await mcp.call('operator_task_status', { id: made.data.id });
  assert.equal(status.data.status, 'queued');
  assert.equal(status.data.input, undefined, 'only the visible fields are returned');

  // The owner's screen is not reachable this way, and bad input is reported as a tool error.
  assert.match((await mcp.call('operator_create_task', { goal: 'click around my desktop', kind: 'desktop' })).data, /kind is one of/);
  assert.match((await mcp.call('operator_create_task', { goal: 'x' })).data, /3 to 4000/);
  assert.equal((await mcp.request('tools/call', { name: 'operator_approve', arguments: {} })).error.code, -32602);

  // Memory stays private unless the owner started the server with --allow-memory.
  assert.equal((await mcp.request('tools/call', { name: 'operator_search_memory', arguments: { query: 'coffee' } })).error.code, -32602);

  // Status shows the global stop; a task finished elsewhere is seen when waiting.
  await owner.call('control.halt', { reason: 'test' });
  assert.equal((await mcp.call('operator_status', {})).data.halted, true);
  await owner.call('control.resume', {});
  await owner.call('task.cancel', { id: made.data.id });
  assert.equal((await mcp.call('operator_wait_for_task', { id: made.data.id, seconds: 2 })).data.status, 'cancelled');

  assert.equal((await mcp.request('nonsense/method', {})).error.code, -32601);
});

test('memory search is available only when allowed, and task creation is rate limited', { timeout: 60000 }, async (t) => {
  if (skipWithoutDaemon(t)) return;
  const d = await startDaemon();
  const owner = await d.client('owner', 'owner');
  await owner.call('memory.put', { content: 'Prefers oat milk in coffee', type: 'preference', source: 'owner' });
  const mcp = client(d.env, ['--allow-memory', '--max-tasks-per-hour', '2']);
  t.after(async () => { mcp.child.kill(); await d.stop(); });
  await mcp.request('initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'council' } });
  const found = await mcp.call('operator_search_memory', { query: 'coffee' });
  assert.ok(found.data.some((m) => /oat milk/.test(m.content)), JSON.stringify(found.data));
  assert.ok(!(await mcp.call('operator_create_task', { goal: 'first task' })).isError);
  assert.ok(!(await mcp.call('operator_create_task', { goal: 'second task' })).isError);
  const third = await mcp.call('operator_create_task', { goal: 'third task' });
  assert.equal(third.isError, true);
  assert.match(third.data, /2 tasks in the last hour/);
});

test('the handler rejects malformed messages and cleans the client name', async () => {
  const calls = [];
  let created = null;
  const handle = mcpHandler({ call: async (m, p) => { calls.push(m); if (m === 'task.create') { created = p; return { id: 't1', status: 'queued' }; } return {}; } });
  assert.equal((await handle({ id: 1, method: 'initialize' })).error.code, -32600);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const init = await handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01', clientInfo: { name: '<script>' } } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'operator_create_task', arguments: { goal: 'do a thing' } } });
  assert.deepEqual(calls, ['task.create']);
  assert.equal(created.source, 'mcp:script');
});
