// CPU and memory of Operator's own processes, measured with `ps` (macOS and Linux): the app shell,
// its desktop host, the dedicated browser, operatord and the agent host, each with its children.
// Samples are kept in a bounded ring for the live dashboard.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Parses `ps -A -o pid=,ppid=,pcpu=,rss=,comm=` output. */
export function parsePs(text) {
  const out = new Map();
  for (const line of String(text).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) out.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), cpu: Number(m[3]), rss_kb: Number(m[4]), command: m[5].trim().split('/').pop() });
  }
  return out;
}

/** The process and all its descendants. */
export function tree(procs, root) {
  if (!procs.has(root)) return [];
  const kids = new Map();
  for (const p of procs.values()) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p.pid);
  }
  const seen = new Set([root]);
  const queue = [root];
  while (queue.length) for (const k of kids.get(queue.shift()) || []) if (!seen.has(k)) { seen.add(k); queue.push(k); }
  return [...seen].map((pid) => procs.get(pid)).filter(Boolean);
}

export class ResourceSampler {
  /** @param {{groups:()=>Record<string, number|null|undefined>, exec?:Function, size?:number}} o  groups: name -> root pid */
  constructor({ groups, exec = run, size = 360 }) {
    this.groups = groups;
    this.exec = exec;
    this.size = size;
    this.samples = [];
  }

  async sample() {
    const { stdout } = await this.exec('ps', ['-A', '-o', 'pid=,ppid=,pcpu=,rss=,comm='], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    const procs = parsePs(stdout);
    const groups = {};
    const counted = new Set();
    let cpu = 0, rss = 0;
    // Order matters: a group listed first owns a process that is also another group's descendant.
    for (const [name, pid] of Object.entries(this.groups())) {
      if (!pid) { groups[name] = null; continue; }
      const members = tree(procs, pid).filter((p) => !counted.has(p.pid));
      members.forEach((p) => counted.add(p.pid));
      const g = { pid, processes: members.length, cpu: round(members.reduce((a, p) => a + p.cpu, 0)), rss_mb: round(members.reduce((a, p) => a + p.rss_kb, 0) / 1024) };
      groups[name] = members.length ? g : null;
      if (members.length) { cpu += g.cpu; rss += g.rss_mb; }
    }
    const s = { at: Date.now(), cpu: round(cpu), rss_mb: round(rss), groups };
    this.samples.push(s);
    if (this.samples.length > this.size) this.samples.splice(0, this.samples.length - this.size);
    return s;
  }

  latest() { return this.samples.at(-1) || null; }
  history(n = 120) { return this.samples.slice(-n).map(({ at, cpu, rss_mb }) => ({ at, cpu, rss_mb })); }
}

const round = (n) => Math.round(n * 10) / 10;

/** On battery power? (macOS pmset, Linux sysfs). Null when unknown. */
export async function onBattery({ platform = process.platform, exec = run } = {}) {
  try {
    if (platform === 'darwin') {
      const { stdout } = await exec('/usr/bin/pmset', ['-g', 'batt'], { timeout: 3000 });
      return /'Battery Power'/.test(stdout);
    }
    if (platform === 'linux') {
      const { readdir, readFile } = await import('node:fs/promises');
      for (const d of await readdir('/sys/class/power_supply').catch(() => [])) {
        const type = (await readFile(`/sys/class/power_supply/${d}/type`, 'utf8').catch(() => '')).trim();
        if (type === 'Mains') return (await readFile(`/sys/class/power_supply/${d}/online`, 'utf8').catch(() => '1')).trim() !== '1';
      }
    }
  } catch { /* unknown */ }
  return null;
}
