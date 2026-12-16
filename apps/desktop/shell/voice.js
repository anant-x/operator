// Voice for the command window: speech to text through the owner's OpenAI key (read from the OS
// credential store by the caller, never from a file), and text to speech with the system voice.
import { spawn } from 'node:child_process';

const MAX_AUDIO = 24 * 1024 * 1024;
const TYPES = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav' };

/** Decodes the recorder's data URL. Throws on anything that is not a bounded audio clip. */
export function decodeAudio(dataUrl) {
  const m = /^data:(audio\/[\w.+-]+)(?:;codecs=[\w.,"-]+)?;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw Error('The recording could not be read.');
  const type = m[1].toLowerCase();
  if (!TYPES[type]) throw Error('That recording format is not supported.');
  const bytes = Buffer.from(m[2], 'base64');
  if (!bytes.length) throw Error('Nothing was recorded.');
  if (bytes.length > MAX_AUDIO) throw Error('Keep a voice command under a few minutes.');
  return { type, ext: TYPES[type], bytes };
}

/**
 * @param {{audio:string, key:string|null, fetchImpl?:typeof fetch, model?:string, language?:string}} o
 * @returns {Promise<{text:string, model:string, ms:number}>}
 */
export async function transcribe({ audio, key, fetchImpl = fetch, model = process.env.OPERATOR_TRANSCRIBE_MODEL || 'whisper-1', language }) {
  if (!key) throw Error('Voice commands need an OpenAI key. Add one in Connections; it is kept in your keychain.');
  const { type, ext, bytes } = decodeAudio(audio);
  const form = new FormData();
  form.append('file', new Blob([bytes], { type }), `command.${ext}`);
  form.append('model', model);
  if (language && /^[a-z]{2}$/.test(language)) form.append('language', language);
  const started = Date.now();
  const res = await fetchImpl('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(60000) });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw Error(res.status === 401 ? 'OpenAI rejected the key. Replace it in Connections.' : `Transcription failed (${res.status}). ${detail.slice(0, 200)}`);
  }
  const json = await res.json();
  return { text: String(json.text || '').trim().slice(0, 8000), model, ms: Date.now() - started };
}

let speaking = null;
/** Speaks text with the system voice (macOS `say`, Linux `spd-say`); a new phrase interrupts the last. */
export function speak(text, { platform = process.platform, spawnImpl = spawn } = {}) {
  const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
  speaking?.kill();
  speaking = null;
  if (!t) return { ok: true, stopped: true };
  const [cmd, args] = platform === 'darwin' ? ['/usr/bin/say', [t]] : platform === 'linux' ? ['spd-say', ['--wait', t]] : [null, []];
  if (!cmd) throw Error('Speech is not available on this system.');
  const child = spawnImpl(cmd, args, { stdio: 'ignore' });
  child.on?.('error', () => {});
  child.on?.('exit', () => { if (speaking === child) speaking = null; });
  speaking = child;
  return { ok: true };
}
