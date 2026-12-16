import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { decodeAudio, transcribe, speak } from '../../apps/desktop/shell/voice.js';

const clip = 'data:audio/webm;codecs=opus;base64,' + Buffer.from('fake-audio').toString('base64');

test('recordings are decoded only when they are bounded audio', () => {
  assert.equal(decodeAudio(clip).ext, 'webm');
  assert.throws(() => decodeAudio('data:text/html;base64,PGI+'), /could not be read/);
  assert.throws(() => decodeAudio('data:audio/x-evil;base64,AAAA'), /not supported/);
  assert.throws(() => decodeAudio('data:audio/webm;base64,'), /could not be read|Nothing/);
});

test('transcription sends the clip with the key in the header and returns the text', async () => {
  let seen;
  const fetchImpl = async (url, opts) => { seen = { url, opts }; return { ok: true, json: async () => ({ text: ' Summarize my inbox ' }) }; };
  const r = await transcribe({ audio: clip, key: 'sk-test-0123456789abcdefghij', fetchImpl, model: 'whisper-1' });
  assert.equal(r.text, 'Summarize my inbox');
  assert.equal(seen.url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(seen.opts.headers.authorization, 'Bearer sk-test-0123456789abcdefghij');
  assert.equal(seen.opts.body.get('model'), 'whisper-1');
  assert.equal(seen.opts.body.get('file').type, 'audio/webm');
  await assert.rejects(transcribe({ audio: clip, key: null, fetchImpl }), /need an OpenAI key/);
  await assert.rejects(transcribe({ audio: clip, key: 'k', fetchImpl: async () => ({ ok: false, status: 401, text: async () => '' }) }), /rejected the key/);
});

test('speech uses the system voice and a new phrase interrupts the last', () => {
  const spawned = [];
  const spawnImpl = (cmd, args) => { const c = Object.assign(new EventEmitter(), { killed: false, kill() { this.killed = true; } }); spawned.push({ cmd, args, c }); return c; };
  speak('Hello there', { platform: 'darwin', spawnImpl });
  speak('Second', { platform: 'darwin', spawnImpl });
  assert.equal(spawned[0].cmd, '/usr/bin/say');
  assert.deepEqual(spawned[1].args, ['Second']);
  assert.equal(spawned[0].c.killed, true);
  assert.throws(() => speak('x', { platform: 'win32', spawnImpl }), /not available/);
});
