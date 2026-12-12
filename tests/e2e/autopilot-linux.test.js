import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linuxDriver } from '../../apps/desktop/autopilot/drivers.js';
import { Autopilot } from '../../apps/desktop/autopilot/agent.js';

const has = (bin) => { try { execFileSync('which', [bin], { stdio: 'ignore' }); return true; } catch { return false; } };
const ready = process.platform === 'linux' && ['Xvfb', 'xdotool', 'import'].every(has);

test('Linux driver drives a real X display through the Autopilot loop', { skip: !ready && 'needs Xvfb, xdotool and ImageMagick', timeout: 60000 }, async (t) => {
  const display = ':' + (90 + Math.floor(Math.random() * 9));
  const xvfb = spawn('Xvfb', [display, '-screen', '0', '2560x1440x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  const home = await mkdtemp(join(tmpdir(), 'autopilot-x-'));
  t.after(async () => { xvfb.kill(); await rm(home, { recursive: true, force: true }); });
  await new Promise((r) => setTimeout(r, 800));
  const driver = linuxDriver({ display });
  // Some headless X servers ignore pointer warps; only check positions where moves are honoured.
  await driver.move({ x: 10, y: 10 });
  const warps = (await driver.cursor()).x === 10;

  const shot = await driver.screenshot();
  assert.equal(shot.width, 1920);
  assert.equal(shot.height, 1080);
  assert.equal(shot.physicalWidth, 2560);
  assert.equal(Buffer.from(shot.data, 'base64').subarray(0, 2).toString('hex'), 'ffd8', 'JPEG frame');

  const responses = [
    { content: [{ type: 'tool_use', id: 'c1', name: 'left_click', input: { coordinate: [960, 540] }, toolset_name: 'computer' },
      { type: 'tool_use', id: 'c2', name: 'scroll', input: { coordinate: [100, 100], scroll_direction: 'down', scroll_amount: 2 }, toolset_name: 'computer' },
      { type: 'tool_use', id: 'c3', name: 'key', input: { text: 'ctrl+a' }, toolset_name: 'computer' },
      { type: 'tool_use', id: 'c4', name: 'mouse_move', input: { coordinate: [480, 270] }, toolset_name: 'computer' },
      { type: 'tool_use', id: 'c5', name: 'cursor_position', input: {}, toolset_name: 'computer' },
      { type: 'tool_use', id: 'c6', name: 'zoom', input: { region: [0, 0, 400, 300] }, toolset_name: 'computer' }], stop_reason: 'tool_use', usage: {} },
    { content: [{ type: 'tool_use', id: 'c7', name: 'task_complete', input: { summary: 'Exercised the driver', evidence: 'every action returned without error' } }], stop_reason: 'tool_use', usage: {} },
    { content: [{ type: 'text', text: JSON.stringify({ verified: true, reason: 'The display responded.' }) }], stop_reason: 'end_turn', usage: {} },
  ];
  const sent = [];
  const client = { beta: { messages: { create: async (body) => { sent.push(structuredClone(body)); return responses.shift(); } } } };
  const agent = new Autopilot({ client, driver, home, settleMs: 50, ask: async () => ({ approved: true }) });
  const result = await agent.run('exercise the driver');
  assert.equal(result.ok, true, result.error);
  assert.equal(result.verified, true);
  assert.equal(sent[2].messages[0].content[1].type, 'image', 'the verifier judged a real X screenshot');
  const results = sent[1].messages.at(-1).content;
  assert.ok(results.every((r) => !r.is_error), JSON.stringify(results.filter((r) => r.is_error)));
  assert.match(results[4].content, /^X=\d+,Y=\d+$/);
  if (warps) {
    assert.equal(results[4].content, 'X=480,Y=270', 'cursor maps back to screenshot space');
    assert.deepEqual(await driver.cursor(), { x: 640, y: 360 });
  } else t.diagnostic('This X server ignores pointer warps; position checks skipped.');
  assert.ok(results[5].content[0].type === 'image');
});
