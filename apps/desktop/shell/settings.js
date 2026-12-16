// The app's own settings (~/.operator/app.json): theme, shortcuts, performance mode, where browser
// tasks run and whether the dedicated browser runs in the background. Never credentials: those are
// in the OS store.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const DEFAULTS = Object.freeze({
  theme: 'obsidian',                 // obsidian | dark | light | system
  mode: 'balanced',                  // balanced | battery | performance | auto (battery when unplugged)
  // v17.1: browser work happens in the owner's own Chrome (Connect Chrome). The dedicated browser
  // (a separate profile) is off unless the owner turns it on, and browser tasks wait for Chrome
  // unless they allow the isolated browser as a fallback.
  browserBackground: false,          // keep a separate dedicated browser with the extension running
  browserFallback: 'wait',           // wait | isolated: what a browser task does while Chrome is not connected
  settingsVersion: 2,
  shortcuts: { command: 'Alt+Space', stop: 'Alt+Shift+Super+9', voice: 'Alt+Shift+Space', show: 'Alt+Shift+Super+O' },
  reduceMotion: false,
  notifyApprovals: true,
  notifyFailures: true,
  voice: { enabled: true, speakReplies: false, input: null },
});

const MODES = new Set(['balanced', 'battery', 'performance', 'auto']);
const THEMES = new Set(['obsidian', 'dark', 'light', 'system']);
// An accelerator like "Alt+Shift+Space": modifiers then one key.
const ACCEL = /^((Alt|Shift|Super|Control|Ctrl|Command|Cmd|CmdOrCtrl|Option)\+){1,4}([A-Z0-9]|F\d{1,2}|Space|Enter|Escape|Backquote|Period|Comma|Slash)$/;

/** Host settings per performance mode (applied to the agent host through operatord). */
export function modeEnv(mode) {
  switch (mode) {
    case 'battery': return { OPERATOR_MONITOR_SECONDS: '15', OPERATOR_BROWSER_AGENTS: '1', OPERATOR_TOOL_AGENTS: '2' };
    case 'performance': return { OPERATOR_MONITOR_SECONDS: '3', OPERATOR_BROWSER_AGENTS: '4', OPERATOR_TOOL_AGENTS: '6' };
    default: return {};
  }
}

export function sanitize(input = {}, base = DEFAULTS) {
  const out = structuredClone(base);
  if (THEMES.has(input.theme)) out.theme = input.theme;
  if (MODES.has(input.mode)) out.mode = input.mode;
  for (const k of ['browserBackground', 'reduceMotion', 'notifyApprovals', 'notifyFailures']) if (typeof input[k] === 'boolean') out[k] = input[k];
  if (['wait', 'isolated'].includes(input.browserFallback)) out.browserFallback = input.browserFallback;
  if (input.shortcuts && typeof input.shortcuts === 'object') {
    for (const k of Object.keys(DEFAULTS.shortcuts)) {
      const v = input.shortcuts[k];
      if (v === '' || v === null) out.shortcuts[k] = '';
      else if (typeof v === 'string' && ACCEL.test(v)) out.shortcuts[k] = v;
    }
  }
  if (input.voice && typeof input.voice === 'object') {
    if (typeof input.voice.enabled === 'boolean') out.voice.enabled = input.voice.enabled;
    if (typeof input.voice.speakReplies === 'boolean') out.voice.speakReplies = input.voice.speakReplies;
    if (input.voice.input === null || (typeof input.voice.input === 'string' && input.voice.input.length < 200)) out.voice.input = input.voice.input;
  }
  return out;
}

export class AppSettings {
  constructor(file) { this.file = file; this.value = structuredClone(DEFAULTS); }

  async load() {
    let raw = null;
    try { raw = JSON.parse(await readFile(this.file, 'utf8')); } catch { /* first launch */ }
    this.value = raw ? sanitize(raw) : structuredClone(DEFAULTS);
    // Settings from v17.0 (no settingsVersion) had the dedicated browser on by default: browser
    // work moves to the owner's Chrome, so it is turned off once. The owner can turn it back on.
    if (raw && !(Number(raw.settingsVersion) >= 2)) await this.update({ browserBackground: false }).catch(() => {});
    return this.value;
  }

  async update(patch) {
    const merged = { ...this.value, ...patch, shortcuts: { ...this.value.shortcuts, ...(patch?.shortcuts || {}) }, voice: { ...this.value.voice, ...(patch?.voice || {}) } };
    this.value = sanitize(merged, this.value);
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(this.value, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, this.file);
    return this.value;
  }
}
