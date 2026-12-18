# Architecture

```
 Operator.app (Tauri 2, Rust: native/app)
   window · menu bar · deep links (operator://)
   │ stdio RPC
   ▼
 Desktop host (Node: apps/desktop/shell.js)
   installation manager · updater · health engine · Chrome connector · provider settings
   │ starts / inspects / never downgrades                         ▲ Chrome native messaging
   ▼                                                              │
 operatord (Rust: native/operatord)  ◄──── endpoint relay ──── Chrome host (apps/chrome/host.js)
   SQLite store: tasks, leases, checkpoints,                      ▲
   journal, events, memory, shared settings                       │
   lifecycle lock · inspect · takeover · safe mode            Operator extension in your Chrome
   supervisor (workers.json)                                      (apps/extension)
   │ spawns and restarts
   ▼
 Agent host (Node: apps/core/host.js)
   browser worker · desktop agents · tool agents
   model router (packages/providers), also served to the extension
   recovery (packages/daemon-client) · routing (packages/routing)
```

## Components

**The app** (`native/app`) is the window, the menu bar item and the `operator://` link handler. It
starts the desktop host on the Node runtime bundled in the app and talks to it over stdio.

**The desktop host** (`apps/desktop`) is everything the app needs from Node:

- *Installation manager* (`install/manager.js`): finds every copy of Operator, which one is
  installed (canonical), running instances, translocated or disk-image copies, Open at login and
  LaunchServices registrations. Archives extra copies on request.
- *Updater* (`update/`): the signed update transaction ([Updates](UPDATES.md)).
- *Health engine* (`health/`): checks ten components from real state, repairs what is safe to
  repair, journals every attempt, and explains the rest ([Troubleshooting](TROUBLESHOOTING.md)).
- *Chrome connector* (`apps/chrome/install.js`): Connect Chrome, connection state and repair
  ([Chrome](CHROME.md)).

**operatord** (`native/operatord`) is the background service. It owns the database
(`~/.operator/daemon/operator.db`) and everything durable: tasks with leases and checkpoints, the
action journal with idempotency keys, events, memory, and the shared provider settings. It
supervises the agent host (restarting it with backoff), relays calls between agents and the Chrome
extension, and enforces the global halt. Clients connect over a private Unix socket with an agent
or owner token.

**The agent host** (`apps/core/host.js`) runs the agents. Each worker leases tasks of its kinds
from operatord, runs them concurrently up to its capacity, checkpoints, and records every
consequential action in the journal before taking it.

**One browser engine (18.1).** Commands typed in the app are routed by `packages/routing/intent.js`,
which weighs the command's words, the Chrome tabs that are open, the app in front and routes the
owner corrected before. A browser task from the app runs on the extension's engine (its agent pool
and step loop, the same one the side panel uses): the agent host's browser worker starts it over
the relay (`apps/core/sharedBrowser.js`), follows its live state and shows which tab it controls.
Every step the engine plans, from either interface, is planned with the app's model router, served
to the extension as the `models` endpoint (`apps/core/modelEndpoint.js`), so both have the same
providers, fallbacks and retries. Each consequential step of a task from the app is authorized by
operatord's approvals and journalled; the extension's own rules still apply on top. With an
extension from before 18.1 the worker uses the app's own Chrome agent (`apps/core/chromeAgent.js`).

## How v18 keeps it running

**One background service, owned by the installed copy.** operatord holds an exclusive lock whose
record names the holder (pid, start time, executable, version, build, socket). `operatord inspect`
classifies the situation without needing the socket: `healthy`, `not_running`, `stale_socket`,
`stale_lock`, `hung`, `stopping` or `foreign_holder`. The launcher acts on that: it starts a
missing service, clears stale files, and takes over a hung one only after verifying the pid is
still that operatord (SIGTERM, bounded wait, SIGKILL). It replaces a service only when that
service is *older*; a newer one is used as it is. The installed app registers as the owner, and a
client older than the owner (including v16 to v17.1, which do not identify themselves) cannot stop
or reload it while the owner is connected.

**Agents do not outlive the service.** The supervisor passes the service's pid to the agent host,
which watches it and exits, handing its tasks back, if the service is killed outright. A restarted
service therefore runs exactly one agent host.

**Safe mode.** If the service ends without shutting down cleanly three times in ten minutes, it
starts without its workers and says why; the owner leaves safe mode from the Health Center.

**Tasks survive failures.** A task's failure is classified (`packages/daemon-client/recovery.js`):

- *Transient* (network down, timeouts, rate limits, overloaded or failing providers, the Mac
  sleeping, Chrome disconnected, the service restarting): retried without using one of the task's
  attempts, after a wait suited to the cause, at most 12 times.
- *Retryable*: retried, using an attempt.
- *Final* (refused key, exhausted quota, no usable model, an action whose outcome is uncertain):
  stops with an explanation of what you can do.

Sleep is detected from the wall clock running ahead of the monotonic clock. A worker that dies
mid-task loses its lease, and the task is picked up again from its last checkpoint; any action it
had started but not confirmed is marked uncertain and must be reconciled (checked against the real
world, or confirmed by you) before the task continues, so nothing is done twice.

**Resources.** Agents start nothing new under critical memory pressure and one task at a time
under a warning. Operator's mode (Balanced, Battery, Performance, or Auto, which uses Battery when
unplugged) sets how many agents run and how often the monitor samples. Agent logs
(`~/.operator/daemon/logs/<name>.log`) move to `.log.1` when they pass 10 MB at an agent start, the
Chrome host log at 1 MB, and the recovery journal keeps one previous file; an agent that runs for
weeks without restarting can still grow its log past 10 MB until its next start.

**One configuration.** Provider keys stay in the keychain; providers, routing and limits live in
operatord as one versioned document that the agents reload live ([Providers](PROVIDERS.md)).

## Data on disk

See the table in [Installation](INSTALL.md#where-your-data-lives).
