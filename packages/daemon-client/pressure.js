// Memory pressure (v18), so agents do not pile onto a Mac that is already swapping.
//
// macOS reports it directly (kern.memorystatus_vm_pressure_level: 1 normal, 2 warn, 4 critical,
// the same signal Activity Monitor's pressure graph uses). Free memory is not a useful measure
// there: macOS keeps it near zero on purpose. Linux reports MemAvailable. Elsewhere the level is
// unknown and nothing is limited.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const sysctl = () => new Promise((resolve, reject) => {
  execFile('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeout: 2000 }, (e, out) => (e ? reject(e) : resolve(out)));
});

/** @returns {Promise<{level:'normal'|'warn'|'critical'|'unknown', detail:string}>} */
export async function memoryPressure({ platform = process.platform, run = sysctl, read = () => readFile('/proc/meminfo', 'utf8') } = {}) {
  try {
    if (platform === 'darwin') {
      const n = Number(String(await run()).trim());
      const level = n >= 4 ? 'critical' : n >= 2 ? 'warn' : n === 1 ? 'normal' : 'unknown';
      return { level, detail: `macOS memory pressure level ${n}` };
    }
    if (platform === 'linux') return levelFromMeminfo(await read());
  } catch (e) {
    return { level: 'unknown', detail: `could not read memory pressure: ${e.message}` };
  }
  return { level: 'unknown', detail: `not measured on ${platform}` };
}

/** Linux: under 10% of memory available is a warning, under 5% critical. */
export function levelFromMeminfo(text) {
  const kb = (name) => Number(new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, 'm').exec(String(text))?.[1]);
  const total = kb('MemTotal'), avail = kb('MemAvailable');
  if (!(total > 0) || !(avail >= 0)) return { level: 'unknown', detail: 'MemAvailable not reported' };
  const share = avail / total;
  const level = share < 0.05 ? 'critical' : share < 0.10 ? 'warn' : 'normal';
  return { level, detail: `${Math.round(avail / 1024)} MB of ${Math.round(total / 1024)} MB available (${(share * 100).toFixed(1)}%)` };
}
