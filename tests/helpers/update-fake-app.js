// Stands in for Operator.app in update tests: the installer launches it after swapping the
// bundle, as macOS would launch the real app. It does what apps/desktop/start.js does with the
// updater (settle the update, start the core from the bundle, run the health checks) and then
// behaves as its configured mode says:
//   commit     report healthy (the default)
//   unhealthy  report an extension whose identity changed, so the checks fail
//   crash      start the core, then exit before any check (the installer's timeout rolls back)
//   external   find the core's lock held by a process it cannot verify (as startCore reports it):
//              a cause outside this version, so the update is kept and nothing rolls back
// It writes what happened to $out/app-<build>-<pid>.json and runs until it is stopped.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startCore } from '../../apps/core/launch.js';
import { readBundle } from '../../apps/desktop/update/bundle.js';
import { Updater } from '../../apps/desktop/update/updater.js';

const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const env = { ...process.env, ...cfg.env };
writeFileSync(join(cfg.out, `pid-${process.pid}`), '');
const bundle = await readBundle(cfg.app);
const mode = cfg.modes?.[bundle.build] || 'commit';
const report = (o) => writeFileSync(join(cfg.out, `app-${bundle.build}-${process.pid}.json`), JSON.stringify({ build: bundle.build, mode, pid: process.pid, ...o }));
// Asked to quit (the installer rolling back, or the next update): quit once the report is written.
let reported = false, quit = false;
process.on('SIGTERM', () => { if (reported) { core?.close?.(); process.exit(0); } quit = true; });

const updater = new Updater({ app: cfg.app, env, core: () => core, waitPids: [], launchCommand: cfg.launch, healthTimeoutS: cfg.healthTimeoutS, profile: cfg.profile });
const settle = await updater.init();
let core = null;
core = mode === 'external' && settle.verify
  ? { available: false, code: 'foreign_holder', reason: 'operatord.lock is held by pid 4242 (not an operatord this copy can verify).' }
  : await startCore({ env: { ...env, OPERATOR_BUNDLED_DAEMON: bundle.daemon }, spec: cfg.spec });
if (mode === 'crash' && settle.verify) process.exit(1);
let result = null;
if (settle.verify) {
  const extensionId = mode === 'unhealthy' ? 'pppppppppppppppppppppppppppppppp' : settle.verify.extension_id;
  result = await updater.verifyLaunch(settle.verify, { extensionId, waitMs: 15000 });
}
report({ verify: Boolean(settle.verify), rollingBack: Boolean(settle.rollingBack), result, status: updater.status(), history: await updater.history() });
reported = true;
if (quit) { core?.close?.(); process.exit(0); }
setInterval(() => {}, 1000);
