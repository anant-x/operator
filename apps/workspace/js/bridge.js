// The workspace's only way into Operator: the native shell's `rpc` command, which forwards to the
// desktop host (apps/desktop/shell.js), and the shell's events. There is no fallback data: when
// the host is not connected the interface says so.
const T = globalThis.__TAURI__;

export const connected = Boolean(T?.core?.invoke);

export class HostUnavailable extends Error {
  constructor() { super('Operator\'s desktop host is not connected. Open Operator from Applications.'); }
}

/** One request to the desktop host. */
export async function rpc(method, params = {}) {
  if (!connected) throw new HostUnavailable();
  try { return await T.core.invoke('rpc', { method, params }); }
  catch (e) { throw e instanceof Error ? e : new Error(String(e?.message || e)); }
}

/** One owner call to the daemon, through the host's allowlist. */
export const core = (method, params = {}) => rpc('core.call', { method, params });

/** A native shell command (window management, login item, settings panes, global stop). */
export async function native(command, args = {}) {
  if (!connected) throw new HostUnavailable();
  return T.core.invoke(command, args);
}

/** Listens to an operator:// event. Returns an unlisten function. */
export function on(name, fn) {
  if (!connected || !T.event?.listen) return () => {};
  let off = null, dropped = false;
  T.event.listen(`operator://${name}`, (e) => fn(e.payload)).then((u) => { if (dropped) u(); else off = u; });
  return () => { dropped = true; off?.(); };
}

export const platform = (() => {
  const p = (navigator.userAgentData?.platform || navigator.platform || '').toLowerCase();
  return p.includes('mac') ? 'macos' : p.includes('win') ? 'windows' : 'linux';
})();
