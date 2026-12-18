// The updater inside the running app: status lines for the menu bar, commands from it, and the
// side panel's Updates settings. The Swift launcher reads lines that start with "@operator " on
// this process's stdout and writes commands ("update.check", "update.channel nightly"…) to stdin.
import { EXIT_FOR_UPDATE, Updater } from './updater.js';

export { EXIT_FOR_UPDATE };

export const line = (type, data = {}) => '@operator ' + JSON.stringify({ type, ...data });

/**
 * @param {object} o
 * @param {{current:any}} o.core            holder of startCore's result (it is replaced after a restart of the core)
 * @param {{busy:()=>boolean, suspend:(r:string)=>Promise<void>}} [o.autopilot]
 * @param {(info:object)=>void} o.onRestart  quit for the installer (exit EXIT_FOR_UPDATE)
 */
export async function createAppUpdater({ env = process.env, core, autopilot = null, profile = null, log = () => {}, out = (l) => process.stdout.write(l + '\n'), onRestart, ...options }) {
  const updater = new Updater({
    app: env.OPERATOR_APP_BUNDLE || null, env, core: () => core.current, profile, log,
    autopilot: { busy: () => Boolean(autopilot?.busy()), suspend: (reason) => autopilot?.suspend(reason) },
    ...options,
  });
  let settle = {};
  try { settle = await updater.init(); } catch (e) { log(`Updates are unavailable: ${e.message}`); }
  updater.on('status', (s) => out(line('update', s)));
  updater.on('restart', (info) => { updater.stop(); onRestart(info); });
  out(line('update', updater.status()));

  const run = async (fn) => {
    try { return await fn(); } catch (e) { out(line('update.error', { message: e.message })); return null; }
  };

  /** A command line from the menu bar. Returns true when it was an update command. */
  async function command(text) {
    const [cmd, arg] = String(text).trim().split(/\s+/, 2);
    switch (cmd) {
      case 'update.status': out(line('update', updater.status())); return true;
      case 'update.check': await run(() => updater.check({ manual: true })); return true;
      case 'update.retry': await run(() => updater.retryUpdate()); return true;
      case 'update.repair': await run(() => updater.repair()); return true;
      case 'update.install': await run(() => updater.install({ force: true, reason: 'manual' })); return true;
      case 'update.channel': await run(() => updater.setSettings({ channel: arg })); return true;
      case 'update.auto': await run(() => updater.setSettings({ auto: arg === 'on' })); return true;
      case 'update.rollback': await run(() => updater.rollback()); return true;
      case 'update.history': await run(async () => out(line('update.history', { entries: await updater.history(20) }))); return true;
      default: return false;
    }
  }

  /** One request from the owner's interface (the panel's Updates settings or the native workspace). */
  async function request(req = {}) {
    switch (req.kind) {
      case 'status': return { ...updater.status(), rollback: await updater.rollbackTarget().catch(() => null), history: await updater.history(10) };
      case 'check': return updater.check({ manual: true });
      case 'retry': return updater.retryUpdate();
      case 'repair': return updater.repair();
      case 'install': return updater.install({ force: true, reason: 'manual' });
      case 'settings': {
        const patch = {};
        if (req.channel !== undefined) patch.channel = String(req.channel);
        if (req.auto !== undefined) patch.auto = req.auto === true;
        return updater.setSettings(patch);
      }
      case 'rollback': return updater.rollback();
      default: throw Error('Unknown update request.');
    }
  }

  /** The side panel's window.operatorUpdate(request), for this panel's main frame only. */
  function bridge(panel, url) {
    return async ({ page, frame }, req = {}) => {
      if (page !== panel || frame !== panel.mainFrame() || frame.url() !== url) throw Error('Dedicated Operator panel only.');
      return request(req);
    };
  }

  return { updater, settle, command, bridge, request };
}
