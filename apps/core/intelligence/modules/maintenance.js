// Digital maintenance: free disk space, old downloads piling up, connectors whose tokens were
// rejected or that keep failing, and agent tasks failing the same way again and again. Checks
// run locally; cleaning up moves files to the Trash (recoverable), only inside the Downloads
// folder, and only when the owner's rules allow it.
import { mkdir, readdir, rename, stat, statfs } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { clip, DAY, fingerprint, hash, HOUR } from '../common.js';

const GB = 1024 ** 3;
const gb = (n) => `${(n / GB).toFixed(1)} GB`;

export async function diskFree(path) {
  const s = await statfs(path);
  return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
}

/** Files directly in a folder older than `days`, biggest first. */
export async function oldFiles(dir, days, now = Date.now()) {
  const out = [];
  for (const name of await readdir(dir).catch(() => [])) {
    if (name.startsWith('.')) continue;
    const s = await stat(join(dir, name)).catch(() => null);
    if (s?.isFile() && now - s.mtimeMs > days * DAY) out.push({ name, path: join(dir, name), size: s.size, mtime: s.mtimeMs });
  }
  return out.sort((a, b) => b.size - a.size);
}

export const trashDir = (home, platform = process.platform) => (platform === 'darwin' ? join(home, '.Trash') : join(home, '.local', 'share', 'Trash', 'files'));
const errorKey = (e) => String(e || '').toLowerCase().replace(/\b[0-9a-f]{8,}\b|\d+/g, '#').replace(/\s+/g, ' ').slice(0, 80);

export default {
  name: 'maintenance', area: 'maintenance', intervalMs: 2 * 60 * 60000, monitorMs: 14 * DAY,

  async detect(ctx) {
    const now = ctx.now;
    const cfg = ctx.moduleConfig('maintenance');
    const objective = await ctx.objectiveFor('maintenance');
    const out = [];
    const disk = await diskFree(ctx.home).catch(() => null);
    if (disk && (disk.free < (cfg.minFreeGb ?? 10) * GB || disk.free / disk.total < (cfg.minFreeRatio ?? 0.08))) {
      out.push({ fingerprint: fingerprint('maintenance', 'disk'), kind: 'problem', title: `Disk almost full: ${gb(disk.free)} free of ${gb(disk.total)}`,
        importance: disk.free < 3 * GB ? 0.85 : 0.6, urgency: disk.free < 3 * GB ? 0.9 : 0.4, objective_id: objective?.id, evidence: disk });
    }
    const downloads = cfg.downloads || join(ctx.home, 'Downloads');
    const old = await oldFiles(downloads, cfg.oldDays ?? 30, now);
    const oldBytes = old.reduce((n, f) => n + f.size, 0);
    if (oldBytes > (cfg.downloadsGb ?? 2) * GB) {
      out.push({ fingerprint: fingerprint('maintenance', 'downloads'), kind: 'opportunity', title: `${gb(oldBytes)} of downloads older than ${cfg.oldDays ?? 30} days`,
        detail: old.slice(0, 8).map((f) => `• ${f.name} (${gb(f.size)})`).join('\n'), importance: 0.4 + (disk && disk.free < 20 * GB ? 0.2 : 0), urgency: 0.2, objective_id: objective?.id,
        evidence: { folder: downloads, bytes: oldBytes, files: old.slice(0, 200).map((f) => ({ path: f.path, size: f.size, mtime: f.mtime })) } });
    }
    // Connectors: a rejected token stops a whole source of information until the owner fixes it.
    const status = (await ctx.call('kv.get', { key: 'proactive:status' }).catch(() => null))?.value?.connectors || {};
    for (const [name, st] of Object.entries(status)) {
      if (st.state === 'auth') {
        out.push({ fingerprint: fingerprint('maintenance', 'token', name), kind: 'problem', title: `The ${name} token was rejected`, detail: `Operator cannot read ${name} until a new token is stored.`,
          importance: 0.7, urgency: 0.6, objective_id: objective?.id, evidence: { connector: name, since: st.at } });
      } else if (st.state === 'error' && st.error && st.next_at - st.at >= 2 * HOUR) { // backed off: it failed several times in a row
        out.push({ fingerprint: fingerprint('maintenance', 'connector', name, errorKey(st.error)), kind: 'problem', title: `${name} keeps failing: ${clip(st.error, 120)}`,
          importance: 0.45, urgency: 0.3, objective_id: objective?.id, evidence: { connector: name, error: st.error } });
      }
    }
    // The same failure three times in a day is a problem of its own, not bad luck.
    const failed = (await ctx.tasks({ status: ['failed'], limit: 200 })).filter((t) => (t.finished_at || t.updated_at) > now - DAY);
    const groups = new Map();
    for (const t of failed) { const k = errorKey(t.error); (groups.get(k) || groups.set(k, []).get(k)).push(t); }
    for (const [k, list] of groups) {
      if (list.length < 3 || !k) continue;
      out.push({ fingerprint: fingerprint('maintenance', 'failing', hash(k)), kind: 'problem', title: `${list.length} tasks failed the same way today`, detail: clip(list[0].error, 400),
        importance: 0.6, urgency: 0.5, objective_id: objective?.id, evidence: { error: list[0].error, tasks: list.slice(0, 10).map((t) => ({ id: t.id, kind: t.kind, goal: clip(t.goal, 160) })) } });
    }
    return out;
  },

  async plan(pb) {
    const what = pb.fingerprint.split(':')[1];
    if (what === 'downloads' || what === 'disk') {
      const options = [];
      if (what === 'downloads' || pb.evidence?.free) {
        options.push({ id: 'trash_old_downloads', title: 'Move downloads older than a month to the Trash (recoverable)', category: 'maintenance.cleanup', confidence: 0.85, risk: 0.2, value_minutes: 10,
          steps: [], local: { action: 'trash_old_downloads' }, verify: [{ type: 'local' }, { type: 'gone' }],
          skill: { id: 'maintenance.trash_old_downloads', name: 'Clear out old downloads', recovery: ['Files are in the Trash and can be put back.'] } });
      }
      options.push({ id: 'space_report', title: 'Report what takes the most space and what is safe to remove', category: 'prepare', confidence: 0.6, risk: 0, value_minutes: 15,
        steps: [], local: { action: 'space_report' }, verify: [{ type: 'local' }],
        skill: { id: 'maintenance.space_report', name: 'Find what takes disk space' } });
      return options;
    }
    if (what === 'token') {
      return [{ id: 'owner_token', title: `Store a new ${pb.evidence?.connector} token`, category: 'credentials', confidence: 0.9, risk: 0, value_minutes: 5, steps: [],
        owner: `Create a new ${pb.evidence?.connector} token and store it in the credential store (or the environment), then approve this so Operator checks it.`,
        verify: [{ type: 'gone' }], skill: { id: 'maintenance.renew_token', name: 'Renew a connector token' } }];
    }
    return [{ id: 'diagnose_failures', title: 'Diagnose the repeated failure', category: 'prepare', confidence: 0.65, risk: 0.05, value_minutes: 30,
      steps: [{ ref: 'diag', kind: 'research', goal: 'These Operator tasks keep failing the same way: {{detail}}\nTasks: {{evidence.tasks}}\nWork out the likely cause and what would fix it (configuration, a token, a site change, the task wording). Write DIAGNOSIS.md.' }],
      verify: [{ type: 'tasks' }, { type: 'file', ref: 'diag', pattern: '^DIAGNOSIS\\.md$' }],
      skill: { id: 'maintenance.diagnose_failures', name: 'Diagnose repeated task failures' } }];
  },

  local: {
    /** Moves old files from the Downloads folder (never anywhere else) to the Trash. */
    async trash_old_downloads(ctx, pb) {
      const cfg = ctx.moduleConfig('maintenance');
      const downloads = cfg.downloads || join(ctx.home, 'Downloads');
      const trash = trashDir(ctx.home);
      await mkdir(trash, { recursive: true });
      let moved = 0, bytes = 0;
      for (const f of await oldFiles(downloads, cfg.oldDays ?? 30, ctx.now)) {
        const dest = join(trash, (await stat(join(trash, f.name)).catch(() => null)) ? `${basename(f.name)}.${hash(f.path + f.mtime)}` : f.name);
        try { await rename(f.path, dest); moved++; bytes += f.size; } catch { /* in use or another volume: leave it */ }
      }
      return { ok: true, detail: `moved ${moved} files (${gb(bytes)}) to ${trash}`, moved, bytes };
    },
    /** Read-only: the biggest files in the usual places, written as a report. */
    async space_report(ctx, pb) {
      const dirs = ['Downloads', 'Desktop', 'Movies', 'Videos', 'Documents'].map((d) => join(ctx.home, d));
      const lines = [`# Disk space report`, '', pb.title, ''];
      for (const d of dirs) {
        const files = (await oldFiles(d, 0, ctx.now)).slice(0, 10);
        if (!files.length) continue;
        lines.push(`## ${d}`, ...files.map((f) => `- ${f.name}: ${gb(f.size)}, last changed ${new Date(f.mtime).toDateString()}`), '');
      }
      const path = await ctx.report(pb, lines.join('\n'));
      return { ok: true, detail: `report at ${path}`, path };
    },
  },
};

export const _test = { errorKey };
