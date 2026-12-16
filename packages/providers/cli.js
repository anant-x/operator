// Claude Code and Codex as consultants, through the command-line tools the owner has installed
// and signed in to. They are asked questions and give text answers, nothing else:
//   - no tools: Claude Code runs with --tools "" and no MCP servers; Codex runs in its
//     read-only sandbox;
//   - an empty temporary folder as the working directory, removed afterwards;
//   - an environment of PATH, HOME and locale only, so no API key from Operator's environment
//     reaches them (each tool uses its own sign-in);
//   - no saved sessions.
// They are used for consultation and verification, never for work with tools. Their cost is
// reported as unknown, because a subscription is not billed per call.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, delimiter, dirname } from 'node:path';

export const CLI_PROVIDERS = {
  'claude-code': { label: 'Claude Code', binary: 'claude', vendor: 'anthropic' },
  codex: { label: 'Codex', binary: 'codex', vendor: 'openai' },
};

// A Mac app's PATH is minimal; these are where the tools are usually installed.
const EXTRA_DIRS = (home) => ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(home, '.claude', 'local'), join(home, '.volta', 'bin')];

export async function findCli(name, { env = process.env, home = env.HOME || homedir(), exists = canRun } = {}) {
  const spec = CLI_PROVIDERS[name];
  if (!spec) return null;
  const dirs = [...String(env.PATH || '').split(delimiter).filter(Boolean), ...EXTRA_DIRS(home)];
  for (const dir of dirs) {
    const p = join(dir, spec.binary);
    if (await exists(p)) return p;
  }
  return null;
}
async function canRun(p) { try { await access(p, constants.X_OK); return true; } catch { return false; } }

const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? textOf(b.content) : b.type === 'image' ? '[image omitted]' : '')).filter(Boolean).join('\n') : '');

/** One prompt from a system prompt and a conversation, for a tool that takes a single message. */
export function flatten(system, messages = []) {
  const turns = messages.map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${textOf(m.content)}`).join('\n\n');
  return `${system ? `${system}\n\n` : ''}${messages.length === 1 && messages[0].role === 'user' ? textOf(messages[0].content) : turns}`;
}

export function cliArgs(name, { model, outFile } = {}) {
  const m = model && model !== 'default' ? ['--model', model] : [];
  if (name === 'claude-code') {
    return ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence', ...m];
  }
  if (name === 'codex') {
    return ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--color', 'never', '--json', '-o', outFile, ...m, '-'];
  }
  throw Error(`Unknown command-line provider ${name}`);
}

/** Reads the answer and token counts out of each tool's output. */
export function parseOutput(name, stdout, lastMessage) {
  if (name === 'claude-code') {
    let j;
    try { j = JSON.parse(stdout.trim().split('\n').filter(Boolean).at(-1)); } catch { throw Error('Claude Code returned output that is not JSON.'); }
    if (j.is_error || j.subtype && j.subtype !== 'success') throw Error(`Claude Code: ${String(j.result || j.subtype || 'error').slice(0, 300)}`);
    const u = j.usage || {};
    return { text: String(j.result || '').trim(), usage: { inputTokens: u.input_tokens || 0, outputTokens: u.output_tokens || 0, cacheReadTokens: u.cache_read_input_tokens || 0 } };
  }
  // Codex: the final message is in its output file; token counts come from its JSON events.
  let usage = { inputTokens: 0, outputTokens: 0 };
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const e = JSON.parse(line);
      const u = e.usage || e.msg?.usage || e.payload?.usage;
      if (u && (u.input_tokens != null || u.output_tokens != null)) usage = { inputTokens: u.input_tokens || 0, outputTokens: u.output_tokens || 0, cacheReadTokens: u.cached_input_tokens || 0 };
      if (e.type === 'error' || e.msg?.type === 'error') throw Error(`Codex: ${String(e.message || e.msg?.message || 'error').slice(0, 300)}`);
    } catch (err) { if (/^Codex:/.test(err.message)) throw err; }
  }
  const text = String(lastMessage || '').trim();
  if (!text) throw Error('Codex returned no answer.');
  return { text, usage };
}

/**
 * @param {{name:'claude-code'|'codex', binary:string, spawnImpl?:Function, timeoutMs?:number, env?:object}} o
 */
export function cliAdapter({ name, binary, spawnImpl = spawn, timeoutMs = 240_000, env = process.env }) {
  if (!CLI_PROVIDERS[name]) throw Error(`Unknown command-line provider ${name}`);
  const childEnv = Object.fromEntries(['HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'].filter((k) => env[k]).map((k) => [k, env[k]]));
  // An npm-installed tool is a Node script: its own folder (where npm also put node, usually) and
  // the common install folders go first, because a Mac app starts with a minimal PATH.
  childEnv.PATH = [...new Set([dirname(binary), ...EXTRA_DIRS(env.HOME || homedir()), ...String(env.PATH || '/usr/bin:/bin').split(delimiter)])].filter(Boolean).join(delimiter);
  return {
    name,
    models: {},
    async chat({ model, system, messages, tools = [], signal }) {
      if (tools.length) throw Object.assign(Error(`${CLI_PROVIDERS[name].label} is used for consultation only, without tools.`), { retryable: false });
      const dir = await mkdtemp(join(tmpdir(), 'operator-consult-'));
      const outFile = join(dir, 'answer.txt');
      try {
        const stdout = await new Promise((resolve, reject) => {
          const child = spawnImpl(binary, cliArgs(name, { model, outFile }), { cwd: dir, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
          let out = '', err = '';
          const timer = setTimeout(() => { child.kill('SIGTERM'); reject(Error(`${CLI_PROVIDERS[name].label} did not answer within ${Math.round(timeoutMs / 1000)} s.`)); }, timeoutMs);
          const abort = () => { child.kill('SIGTERM'); reject(signal.reason || Error('Cancelled')); };
          signal?.addEventListener('abort', abort, { once: true });
          child.stdout.on('data', (d) => { out += d; if (out.length > 4_000_000) child.kill('SIGTERM'); });
          child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
          child.on('error', (e) => { clearTimeout(timer); reject(Error(`${CLI_PROVIDERS[name].label} could not start: ${e.message}`)); });
          child.on('close', (code) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            if (code === 0) resolve(out);
            else reject(Error(`${CLI_PROVIDERS[name].label} exited with ${code}: ${(err || out).trim().split('\n').slice(-3).join(' ').slice(0, 300)}`));
          });
          child.stdin.on('error', () => {});
          child.stdin.end(flatten(system, messages));
        });
        const last = name === 'codex' ? await readFile(outFile, 'utf8').catch(() => '') : '';
        const r = parseOutput(name, stdout, last);
        return { text: r.text, toolCalls: [], stopReason: 'end', usage: r.usage, model: model || 'default' };
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}
