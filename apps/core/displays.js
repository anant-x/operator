// Virtual displays (Linux): each desktop agent can get its own X server, so several agents
// operate GUI apps at once without sharing the owner's mouse and keyboard.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function canRunVirtualDisplays() {
  if (process.platform !== 'linux') return false;
  try { execFileSync('which', ['Xvfb'], { stdio: 'ignore' }); execFileSync('which', ['xdotool'], { stdio: 'ignore' }); return true; }
  catch { return false; }
}

/** Starts Xvfb on the first free display number from `from`. Returns {display, number, stop}. */
export async function startVirtualDisplay({ from = 90, width = 1440, height = 900 } = {}) {
  for (let n = from; n < from + 50; n++) {
    if (existsSync(`/tmp/.X11-unix/X${n}`) || existsSync(`/tmp/.X${n}-lock`)) continue;
    const child = spawn('Xvfb', [`:${n}`, '-screen', '0', `${width}x${height}x24`, '-nolisten', 'tcp', '-ac'], { stdio: 'ignore' });
    let exited = false;
    child.once('exit', () => { exited = true; });
    for (let i = 0; i < 100 && !exited; i++) {
      if (existsSync(`/tmp/.X11-unix/X${n}`)) {
        return { display: `:${n}`, number: n, pid: child.pid, stop: () => { try { child.kill('SIGTERM'); } catch { /* gone */ } } };
      }
      await sleep(30);
    }
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }
  throw Error('Could not start a virtual display.');
}

export class DisplayPool {
  constructor(displays) { this.displays = displays; }
  static async start(count, opts = {}) {
    const displays = [];
    let from = opts.from ?? 90;
    for (let i = 0; i < count; i++) {
      const d = await startVirtualDisplay({ ...opts, from });
      displays.push(d);
      from = d.number + 1;
    }
    return new DisplayPool(displays);
  }
  /** Lock names: an agent takes whichever display is free. */
  get resources() { return this.displays.map((d) => `display:virtual:${d.number}`); }
  byResource(resource) { return this.displays.find((d) => `display:virtual:${d.number}` === resource); }
  stop() { for (const d of this.displays) d.stop(); }
}
