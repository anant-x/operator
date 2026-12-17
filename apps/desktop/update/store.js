// The updater's files under ~/.operator/updates. Settings and state are small JSON files written
// atomically; history is an append-only record shown in the app.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function updatePaths(env = process.env) {
  const home = env.OPERATOR_HOME || join(env.HOME || homedir(), '.operator');
  const dir = join(home, 'updates');
  return {
    home, dir,
    settings: join(dir, 'settings.json'),
    state: join(dir, 'state.json'),
    history: join(dir, 'history.json'),
    bad: join(dir, 'bad-builds'),
    downloads: join(dir, 'downloads'),
    staged: join(dir, 'staged'),
    rollback: join(dir, 'rollback'),
    backups: join(dir, 'backups'),
    txn: join(dir, 'txn'),
    archive: join(dir, 'txn-archive'),
    bin: join(dir, 'bin'),
    work: join(dir, 'work'),
    lock: join(dir, 'lock'),
  };
}

export const DEFAULT_SETTINGS = { channel: 'stable', auto: true };

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}

let seq = 0;
export async function writeJson(file, value) {
  await mkdir(join(file, '..'), { recursive: true, mode: 0o700 });
  // Unique per write: two writers in one millisecond must not share (and rename away) a temp file.
  const tmp = `${file}.${process.pid}.${Date.now()}.${(seq = (seq + 1) % 1e9)}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
}

export class UpdateStore {
  constructor(paths) { this.paths = paths; }

  async settings(defaults = DEFAULT_SETTINGS) {
    const s = await readJson(this.paths.settings, {});
    return {
      channel: ['stable', 'nightly'].includes(s.channel) ? s.channel : defaults.channel,
      auto: typeof s.auto === 'boolean' ? s.auto : defaults.auto,
    };
  }

  async setSettings(patch) {
    const s = { ...(await this.settings()), ...patch };
    if (!['stable', 'nightly'].includes(s.channel)) throw new Error('The update channel must be stable or nightly.');
    await writeJson(this.paths.settings, { channel: s.channel, auto: Boolean(s.auto) });
    return s;
  }

  state() { return readJson(this.paths.state, {}); }

  async patchState(patch) {
    const s = { ...(await this.state()), ...patch };
    await writeJson(this.paths.state, s);
    return s;
  }

  async history(limit = 200) {
    const h = await readJson(this.paths.history, []);
    return Array.isArray(h) ? h.slice(-limit) : [];
  }

  async record(event) {
    const h = await this.history(199);
    h.push({ at: new Date().toISOString(), ...event });
    await writeJson(this.paths.history, h);
    return h;
  }

  async badBuilds() {
    try {
      return (await readFile(this.paths.bad, 'utf8')).split('\n').map((l) => Number(l.trim())).filter((n) => Number.isSafeInteger(n) && n > 0);
    } catch { return []; }
  }

  /**
   * Blocks a build on this Mac. `why` ({kind, stage, code, reason}) is kept in state.json so the
   * app can say why; bad-builds itself stays a plain list (install.sh appends to it too).
   */
  async markBad(build, why = null) {
    const bad = await this.badBuilds();
    if (!bad.includes(Number(build))) {
      await mkdir(this.paths.dir, { recursive: true, mode: 0o700 });
      await writeFile(this.paths.bad, [...bad, Number(build)].join('\n') + '\n', { mode: 0o600 });
    }
    if (why) {
      const st = await this.state();
      await this.patchState({ rejections: { ...(st.rejections || {}), [Number(build)]: { ...why, at: Date.now() } } });
    }
  }

  /** Unblocks a build (only for one blocked by a temporary failure; the caller decides). */
  async unmarkBad(build) {
    const bad = await this.badBuilds();
    if (bad.includes(Number(build))) {
      const rest = bad.filter((b) => b !== Number(build));
      await writeFile(this.paths.bad, rest.length ? rest.join('\n') + '\n' : '', { mode: 0o600 });
    }
    const st = await this.state();
    if (st.rejections?.[Number(build)]) {
      const { [Number(build)]: _gone, ...keep } = st.rejections;
      await this.patchState({ rejections: keep });
    }
  }
}
