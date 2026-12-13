#!/usr/bin/env node
// Operator as an MCP server (stdio), so other AI tools, such as the separate AI Council project,
// can hand Operator work. It connects to operatord with the agent role, the same as Operator's
// own workers. It can create tasks and read their status, but it cannot approve anything, change
// rules or automations, or stop and resume Operator. Every task it creates goes through the
// daemon's authorization like any other, and is marked as coming from MCP.
//
//   node apps/core/mcpServer.js [--allow-memory] [--max-tasks-per-hour N]
//
// Memory search is off unless --allow-memory is given: an MCP client may send what it reads to
// its own model provider.
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { connect } from '../../packages/daemon-client/index.js';

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const KINDS = ['research', 'api', 'communication', 'development', 'browser'];
const VISIBLE = ['id', 'kind', 'goal', 'status', 'verified', 'result', 'error', 'waiting_reason', 'created_at', 'finished_at', 'source'];
const pick = (t) => Object.fromEntries(VISIBLE.filter((k) => t?.[k] !== undefined).map((k) => [k, t[k]]));

export function toolList({ allowMemory }) {
  const tools = [
    {
      name: 'operator_create_task',
      description: 'Ask Operator, the owner\'s personal AI operating system, to do something in the background. ' +
        'Consequential steps (sending, buying, deleting, signing in) wait for the owner\'s approval. Returns the task id.',
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['goal'],
        properties: {
          goal: { type: 'string', minLength: 3, maxLength: 4000, description: 'What should be done, in plain words.' },
          kind: { type: 'string', enum: KINDS, description: 'research (web and documents), api (tools and files), communication (drafts and messages), development (code), browser (websites).' },
          priority: { type: 'integer', minimum: -20, maximum: 20 },
        },
      },
    },
    {
      name: 'operator_task_status',
      description: 'The status and, when finished, the verified result of a task Operator is doing.',
      inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', maxLength: 100 } } },
    },
    {
      name: 'operator_wait_for_task',
      description: 'Waits up to the given number of seconds for a task to finish, then returns its status.',
      inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', maxLength: 100 }, seconds: { type: 'integer', minimum: 1, maximum: 120 } } },
    },
    {
      name: 'operator_status',
      description: 'Whether Operator is running or stopped, and how many tasks are running, queued and waiting for the owner.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    },
  ];
  if (allowMemory) tools.push({
    name: 'operator_search_memory',
    description: 'Searches what Operator remembers about the owner (preferences, projects, facts). The owner enabled this.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['query'], properties: { query: { type: 'string', minLength: 2, maxLength: 300 }, limit: { type: 'integer', minimum: 1, maximum: 20 } } },
  });
  return tools;
}

/**
 * The MCP request handler, separate from the transport so it can be tested.
 * @param {{call:Function}} daemon  a daemon client with the agent role
 */
export function mcpHandler(daemon, { allowMemory = false, maxTasksPerHour = 30, version = '17', now = Date.now } = {}) {
  const created = [];
  let clientName = 'mcp';
  const text = (value, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) });

  const tools = {
    async operator_create_task(a) {
      const goal = String(a.goal || '').trim();
      if (goal.length < 3 || goal.length > 4000) throw Error('Give a goal of 3 to 4000 characters.');
      const kind = a.kind == null ? 'research' : String(a.kind);
      if (!KINDS.includes(kind)) throw Error(`kind is one of ${KINDS.join(', ')}.`);
      const hourAgo = now() - 3_600_000;
      while (created.length && created[0] < hourAgo) created.shift();
      if (created.length >= maxTasksPerHour) throw Error(`This connection already created ${maxTasksPerHour} tasks in the last hour. Ask the owner to raise the limit.`);
      const priority = Math.max(-20, Math.min(20, Math.trunc(Number(a.priority) || 0)));
      const task = await daemon.call('task.create', { kind, goal, priority, source: `mcp:${clientName}`, tags: ['mcp'], input: { requested_by: clientName } });
      created.push(now());
      return { id: task.id, status: task.status, note: 'Operator will ask the owner before anything consequential.' };
    },
    async operator_task_status(a) {
      return pick(await daemon.call('task.get', { id: String(a.id || '') }));
    },
    async operator_wait_for_task(a) {
      const seconds = Math.max(1, Math.min(120, Math.trunc(Number(a.seconds) || 30)));
      const r = await daemon.call('task.wait', { ids: [String(a.id || '')], wait_ms: seconds * 1000 });
      return pick(r.tasks?.[0]);
    },
    async operator_status() {
      const h = await daemon.call('health', {});
      return { halted: Boolean(h.halted), tasks: h.tasks || {}, waiting_for_owner: h.pending_approvals || 0 };
    },
    ...(allowMemory ? {
      async operator_search_memory(a) {
        const rows = await daemon.call('memory.search', { query: String(a.query || '').slice(0, 300), limit: Math.max(1, Math.min(20, Math.trunc(Number(a.limit) || 8))) });
        return (rows || []).map((m) => ({ type: m.type, content: m.content, confidence: m.confidence, observed_at: m.observed_at }));
      },
    } : {}),
  };

  return async function handle(msg) {
    const { id, method, params = {} } = msg || {};
    const reply = (result) => (id === undefined ? null : { jsonrpc: '2.0', id, result });
    const fail = (code, message) => (id === undefined ? null : { jsonrpc: '2.0', id, error: { code, message } });
    if (msg?.jsonrpc !== '2.0' || typeof method !== 'string') return fail(-32600, 'Invalid request');
    switch (method) {
      case 'initialize': {
        clientName = String(params.clientInfo?.name || 'mcp').replace(/[^\w.-]/g, '').slice(0, 40) || 'mcp';
        const asked = params.protocolVersion;
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'operator', version },
          instructions: 'Operator runs tasks for its owner. Create a task, then check its status. Consequential actions wait for the owner.',
        });
      }
      case 'notifications/initialized': case 'notifications/cancelled': return null;
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: toolList({ allowMemory }) });
      case 'tools/call': {
        const fn = tools[params.name];
        if (!fn) return fail(-32602, `Unknown tool ${params.name}`);
        try { return reply(text(await fn(params.arguments || {}))); }
        catch (e) { return reply(text(e.message || String(e), true)); }
      }
      default: return fail(-32601, `Method not found: ${method}`);
    }
  };
}

export async function serve({ stdin = process.stdin, stdout = process.stdout, argv = process.argv.slice(2), env = process.env } = {}) {
  const allowMemory = argv.includes('--allow-memory');
  const i = argv.indexOf('--max-tasks-per-hour');
  const maxTasksPerHour = i >= 0 ? Math.max(1, Math.min(500, Number(argv[i + 1]) || 30)) : 30;
  const daemon = await connect({ role: 'agent', client: { name: 'mcp-server' }, env });
  const handle = mcpHandler(daemon, { allowMemory, maxTasksPerHour });
  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    if (line.length > 1_000_000) { stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } }) + '\n'); continue; }
    let msg;
    try { msg = JSON.parse(line); } catch { stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); continue; }
    const out = await handle(msg);
    if (out) stdout.write(JSON.stringify(out) + '\n');
  }
  daemon.close();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  serve().catch((e) => { process.stderr.write(`operator mcp: ${e.message}\n`); process.exit(1); });
}
