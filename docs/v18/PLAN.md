# Operator v18: investigation and plan

This document was written before any v18 code. It records what the v17.1 source shows about the
failures the owner reported, what v18 reuses, the health and recovery contracts, and the order of
work. Each confirmed cause names the code that produces it and the regression test that now
covers it. (The test file names were updated once the tests existed; where the implementation
differs from the plan, the difference is noted in place.)

## 1. Root causes found in the v17.1 source

Status legend: **confirmed** = the code path is shown below and a test reproduces it;
**probable** = consistent with the code and the symptoms, but it depends on macOS behaviour
(LaunchServices, Gatekeeper) that cannot run in CI, so v18 adds detection and diagnostics for it.

### C1. Two Operator versions fight over one daemon (confirmed)

`apps/core/launch.js` (identical logic in v16.0.0, v17.0.0 and v17.1.0) stops any running
operatord whose version or build differs from its own, starts its own binary, and rewrites the
agent host entry in `workers.json` with its own Node and script paths. When two versions run
at the same time (v16 left in Applications and v17.1 opened from Downloads), each launch or host
restart of either one stops the other's daemon and repoints the workers. Symptoms: the old daemon
"comes back", connections are refused while one daemon stops and the other starts, and workers
run the wrong version's code.

Fix: the daemon learns which app owns it (`app.register` with path, version and build). A newer
owner is never replaced by an older client: `daemon.shutdown` and `process.reload` from a client
older than the registered owner (or one that does not identify itself, which v16 to v17.1 do not)
are refused while that owner is connected, and the attempt is reported as an installation
conflict naming the other copy. The v18 launcher only replaces a daemon that is **older** than
itself, re-checks `workers.json` before every reload, and the installation manager shows the
other running copy and offers to quit and archive it.
Tests: `tests/integration/lifecycle.test.js` (legacy client cannot stop a v18-owned daemon;
v18 replaces an older daemon; workers.json is restored).

### C2. A hung or unreachable daemon is reported as "already running" (confirmed)

`operatord run` takes an exclusive `flock`; when the lock is held it prints
`operatord: already running` and **exits 0**, whatever state the holder is in.
`ensureDaemon` (packages/daemon-client) treats "no answer to hello within 10 s" as "not running",
starts a new daemon, which exits 0 because the hung one holds the lock, then waits 10 s and fails
with "operatord did not start in time". Nothing identifies the holder, checks that it is really
operatord, or recovers it, so only a reboot (which kills the holder) helped.

Fix: the lock file records the holder's identity (pid, process start time, executable, version,
build, socket). `operatord inspect` classifies the situation without needing the socket:
`healthy`, `not_running`, `stale_socket`, `stale_lock`, `hung`, `stopping`, `foreign_holder`.
`operatord run --takeover` recovers a hung holder only after verifying that the pid still
belongs to the same operatord process (executable name and start time match the lock record,
so a reused pid is never signalled): SIGTERM, a bounded wait, then SIGKILL. An "already running"
start now exits 0 only when the holder answers; otherwise it exits 4 with the holder's state.
Tests: `tests/integration/lifecycle.test.js` (SIGSTOPped daemon is detected as hung and
replaced; stale socket; stale lock after SIGKILL; pid reuse is refused; unrelated process with a
matching name is never signalled).

### C3. Updates and the Chrome bridge depend on whichever copy ran last (confirmed)

- `ChromeConnector.#writeHost` writes a launcher that `exec`s the Node binary and `host.js`
  inside the running app bundle. If that bundle is an AppTranslocation copy
  (`/private/var/folders/…/AppTranslocation/…`), a copy in Downloads, or a version later moved or
  replaced, Chrome starts a launcher whose paths no longer exist, the host never answers, and
  Chrome reports native host timeouts even though pairing succeeded.
- `workers.json` stores the absolute Node and script paths of the app that wrote it; the daemon
  keeps restarting a worker whose executable is gone until it gives up.
- The daemon binary itself runs detached from the bundle that started it.
- `tauri-plugin-autostart` writes a LaunchAgent pointing at the executable of the copy that
  enabled "Open at login" (a Downloads or translocated copy reopens at every login).
- The updater updates the copy it is running from. A writable copy in Downloads is updated in
  place while the copy in Applications stays on the old version; a translocated copy only gets
  a notice (`installBlocker`) that is easy to miss.

Fix: an installation manager (section 3) with one canonical installation. The Chrome launcher
resolves the canonical app at start (`~/.operator/install/current.json`, then
`/Applications/Operator.app`, then `~/Applications/Operator.app`) and never points into a
translocated or temporary path; it reports a clear error to the extension when no valid app is
found. The health engine checks `workers.json`, the host manifest and the LaunchAgent against
the canonical app and repairs them.
Tests: `tests/unit/install-manager.test.js`, `tests/integration/chrome-v18.test.js` (the launcher
finds the installed app, survives a move, never uses a translocated copy),
`tests/desktop/install.test.js` (a Downloads copy uses the core without taking it over and does
not update itself; the installed copy updates).

### C4. Model changes do not reach running workers (confirmed)

`apps/desktop/shell/providers.js` writes `~/.operator/providers.json`; the agent host builds
its router once at start (`packages/providers/index.js` `createRouter`), so a changed model takes
effect only after the host restarts. Routes in `providers.json` (`cfg.routes`) pin model names and
override per-provider choices. The default Gemini model is hard-coded as `gemini-2.5-pro`
(`packages/providers/index.js:54`), which Google no longer serves to new users. The extension
keeps a second, independent configuration (`apps/extension/shared/types.js`,
`DEFAULT_SETTINGS.apiModel = 'gemini-2.5-flash'`, a separate key and provider).

Fix: one versioned provider configuration owned by the daemon (`config.get`, `config.set` with
a revision and atomic write, a `config.changed` event). Workers rebuild their router on the
event; running tasks keep the revision they started with (recorded on the task) or restart
from their checkpoint. Model ids come from discovery, not constants; the only built-in names are
fallbacks used when discovery is impossible, and they are shown as such. The extension asks the
core for the effective configuration when connected and only uses its own settings when the app
is not installed.
Tests: `tests/unit/providers-v18.test.js` (discovery, configuration documents, live changes),
`tests/integration/config-sync.test.js`.

### C5. A permanently unavailable model fails the task instead of being replaced (confirmed)

`Router.chat` treats 404 and 400 as non-retryable and throws; there is no classification of
"model not found / deprecated / not available to this account", no discovery refresh, and the
circuit breaker is per provider and in memory only. Google's message for this case names the
replacement (`Please update your code to use models/gemini-…`).

Fix: an error classifier (`packages/providers/errors.js`) with the categories the owner listed,
model-level circuit breakers persisted in the daemon, and a recovery policy per category:
refresh discovery and choose a compatible replacement under the owner's policy (never a more
expensive tier without permission), honour `Retry-After`, ask for credential repair, reroute
images to a vision-capable authorised model. A permanently unavailable model is marked
unavailable and never retried until discovery says otherwise.
Tests: `tests/unit/providers-v18.test.js` (classification, retired-model replacement and the
price rule, refused keys, 404 and 429 through a real adapter).

### C6. Gemini tool calls lose their thought signatures (confirmed by the API schema)

The Gemini `Part` schema (discovery document, revision 20261216) carries `thoughtSignature`, an
opaque value the model needs back on later turns; `packages/providers/gemini.js` drops it and
also drops `functionCall.id`. Newer Gemini models reject or degrade multi-turn tool use without
it.
Fix: keep the signature and id on the neutral `tool_call` part and send them back.
Test: `tests/unit/providers-v18.test.js` ("Gemini: thought signatures and provider ids go back
exactly").

### C7. Errors do not say what to do (confirmed)

Most failures surface as raw strings ("operatord did not start in time", "Connection refused",
"No model provider could answer"). There is no catalogue of failure kinds, evidence or next step.
Fix: `apps/desktop/health/` — every check and repair returns a structured result
(what failed, probable cause, evidence, automatic or not, owner action, diagnostic id).

### C8. LaunchServices error -600 and duplicate registrations (probable)

-600 (`procNotFound`) is what LaunchServices returns when it routes an open request to an app
registration whose process is gone or translocated. Several copies with the same bundle id
(`dev.anant-x.operator`) were registered (Applications, Downloads, translocated copies), the
`operator://` deep link and the installer's `open -n` can resolve to any of them, and `-n` starts
a second instance on purpose. v18: the installer opens the canonical path without `-n`; archived
copies are unregistered (`lsregister -u`) and the canonical one re-registered (`lsregister -f`);
the diagnostic report lists every copy of Operator found on disk. (As built, the report does not
include LaunchServices' own registration list.)

### C9. A task that runs while the network drops or the Mac sleeps fails for good (confirmed during stage 8, added after the plan)

`Worker.#run` passed `retryable: Boolean(e?.retryable)` to `task.fail`, and only handlers that
threw `Retryable` set it. The router's "no provider could answer" error does not, so a task that
ran while the Wi-Fi dropped, while the Mac slept or while every provider was overloaded failed at
once, and a retry would have used one of its attempts. An action that reached Chrome before
Chrome disconnected was recorded as failed (the relay answered `unavailable` either way), so an
automatic retry could have repeated a send.
Fix: `packages/daemon-client/recovery.js` classifies each failure (transient, retryable, final);
transient ones are retried without using an attempt, waiting twice as long each time up to 15
minutes, at most `MAX_TRANSIENT_RETRIES` (12, about two hours) times (`tasks::fail`). Sleep is
detected from the wall clock running ahead of the monotonic clock. The relay answers
`interrupted` for a call that reached the browser, and the Chrome agent records such an action
as uncertain, so the retry stops at reconciliation instead of sending again. Agents start nothing
new under critical memory pressure and one task at a time under a warning. Health groups the
last day's failures by kind with the owner's fix.
Tests: `tests/unit/recovery.test.js`, `tests/integration/task-recovery.test.js`, the Rust test
`transient_failures_keep_the_tasks_attempts_and_have_their_own_bound`.

## 2. What v18 reuses

The daemon (tasks, leases, checkpoints, journal, idempotency, endpoints, halt), the supervisor's
backoff and restart limits, the signed updater (manifest, Ed25519 signatures, resumable download,
staging, migration preflight, installer watchdog, rollback), the Chrome bridge (fixed extension
identity, pairing, framing), the router (breakers, policies, verification) and the workspace UI.
None of these is rewritten; v18 adds the missing identity, classification and recovery layers
around them.

## 3. Contracts

### 3.1 Health result

```
{ id, component, status: 'healthy'|'degraded'|'unavailable'|'unknown', version?, checked_at,
  last_ok_at?, summary, cause?, evidence: [string], error?: {code, message},
  repair?: {id, label, automatic: boolean, consequential: boolean}, owner_action?: string,
  diagnostic_id }
```

`unknown` is used whenever a check could not run; a result is never inferred.

### 3.2 Recovery attempt (journaled in the daemon as `recovery.*` events and in
`~/.operator/health/recoveries.jsonl` when the daemon is down)

```
{ id, at, component, failure: {kind, signature}, step: 'detect'|'classify'|'evidence'|'repair'|
  'verify'|'restart'|'safe_mode'|'unresolved', action, ok, detail, duration_ms }
```

Ladder: detect, classify, collect evidence, least disruptive repair, verify, controlled restart,
safe mode after repeated failure, explain what is left. Each repair has an attempt budget and a
cool-down; a repeated failure moves up one rung instead of looping.

### 3.3 Installation record (`~/.operator/install/current.json`)

```
{ app: '/Applications/Operator.app', version, build, bundle_id, arch, recorded_at,
  executable, node, daemon, launched_from: 'applications'|'user_applications'|'downloads'|
  'translocated'|'disk_image'|'other' }
```

Written only by a copy that is in a canonical location (or by the owner's explicit choice).

### 3.4 Provider registry entry (`~/.operator/providers/registry.json`, cached, with expiry)

```
{ provider, model, listed: boolean, verified: 'ok'|'failed'|'untested', capabilities: {text,
  vision, tools, structured, streaming, reasoning}, context_window?, output_limit?,
  pricing?: {input, output, source}, deprecated?: {at?, replacement?, source}, latency_ms?,
  success_rate?, last_ok_at?, last_error?: {kind, message, at}, discovered_at, expires_at }
```

### 3.5 Effective configuration

`config.get` returns `{revision, updated_at, providers, routing: {mode, preferred?, rules},
limits: {monthly_usd?, per_task_usd?, paid_fallback: 'ask'|'allow'|'never'}, privacy}`. Every
task records the revision and the provider and model it used.

## 4. Work order

1. Daemon lifecycle in Rust: identity lock, `inspect`, takeover, owner registration, legacy
   client protection, crash-loop safe mode, stopping state.
2. Launcher and daemon client: inspect-driven start, never downgrade, bounded graceful stop with
   escalation, workers.json integrity.
3. Installation manager: copies, running instances, translocation, canonical install, archive,
   LaunchAgent and LaunchServices repair, integrity.
4. Providers: discovery registry, error classification, model breakers, replacement policy,
   Gemini adapter fixes, unified versioned configuration with live reload.
5. Chrome: canonical launcher, detailed connection states, heartbeat and protocol negotiation,
   Repair Chrome Connection, extension delegating model settings to the core.
6. Health engine and supervisor: checks, recovery ladder, Repair All, actionable errors,
   diagnostic export with redaction.
7. Updater: transaction steps (disk space, identity and architecture, released resources,
   provider and Chrome checks, data integrity), canonical target, no duplicate launch, no
   rollback for external causes.
8. Task recovery budgets, failure knowledge, network and sleep handling, resource limits.
9. Interface: Health Center, provider cards, Chrome states and repair, onboarding checklist.
   Tested by `tests/e2e/workspace-health.test.js` (the real pages against the real host and
   daemon: checklist, Health issues and their diagnostic ids, nav count, Repair All, export on
   disk, routing mode and limits saved in the shared configuration) and
   `tests/unit/health.test.js` (a failed model-list read is shown as text, not an object).
10. Fault injection, acceptance tests, accelerated multi-day evaluation, measurements.
11. Documentation, version 18.0.0, CI, release through the signed pipeline.
