// A supervised worker for update tests: it takes "probe" tasks, saves a checkpoint and keeps
// working until it is stopped, when it hands the task back (as the agent host does). It notes
// each task it starts and the checkpoint it resumed from in $PROBE_LOG.
import { appendFileSync } from 'node:fs';
import { connect } from '../../packages/daemon-client/index.js';
import { Worker } from '../../packages/daemon-client/worker.js';

const client = await connect({ role: 'agent', client: { name: 'probe', pid: process.pid } });
const note = (o) => { if (process.env.PROBE_LOG) appendFileSync(process.env.PROBE_LOG, JSON.stringify({ pid: process.pid, ...o }) + '\n'); };
const worker = new Worker(client, {
  name: 'probe', kinds: ['probe'], leaseMs: 5000,
  async handler(ctx) {
    note({ task: ctx.task.id, resumed_from: ctx.checkpoint });
    await ctx.save({ step: (ctx.checkpoint?.step || 0) + 1 }, 0.5);
    await new Promise((resolve, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }));
  },
});
await worker.start();
const stop = async () => { await worker.stop({ graceMs: 200 }); client.close(); process.exit(0); };
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
