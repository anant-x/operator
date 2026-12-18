# Testing

## What the tests are, and what they are not

Every automated test runs against **controlled stand-ins**: local fake model providers that speak
the real OpenAI-compatible and Gemini wire formats, a local outbox, fake app bundles, and a local
Chromium with Operator's extension loaded. They exercise Operator's real code (the Rust core, the
supervisor, the agent host, the provider adapters, the updater and installer, the Chrome host and
extension) but **no test uses a live account**: not Canvas, WhatsApp, Gmail or Google Calendar,
and not a personal Anthropic, OpenAI or Gemini key. Behaviour against those services, and on the
owner's own Mac, is checked by the owner (see [Limitations](LIMITATIONS.md#not-tested-automatically)).

## Running them

```bash
npm test
```

runs the unit, security, extension, integration and desktop tests (Node's test runner).

```bash
node --test --test-concurrency=2 tests/e2e/*.test.js
```

runs the end-to-end tests: the real app host, core and Chromium (set `OPERATOR_CHROMIUM` to a
Chromium binary).

```bash
cargo test --release --locked --manifest-path native/operatord/Cargo.toml
```

runs the core's Rust tests.

`tests/e2e/browser-parity.test.js` submits the same browser command from the desktop and from the
extension's side panel, against one real Chromium with the extension, the native host, operatord
and the agent host's browser worker. Both runs must use the extension's engine and the app's
models, show the same live states (a provider overload shows Retrying with its countdown, a site
that is not allowed shows Needs a site), ask for approval where each interface asks (the app's
approval for the app's run, the side panel's for its own), pass the same completion check and
leave the same executed steps in the extension's task history.

The upgrade tests (`tests/integration/upgrade-legacy.test.js`, `update-17_1.test.js`) build
operatord as released in 16.0, 17.0 and 17.1 from their git commits (cached in
`~/.cache/operator-legacy`). They need the full git history and a Rust toolchain; without them
they skip, and with `OPERATOR_REQUIRE_LEGACY=1` (as in CI) they fail instead.

## Fault injection

`tests/integration/faults.test.js` and the tests listed in
[the acceptance document](v18/ACCEPTANCE.md) inject 22 kinds of fault and check the **resulting
state**, not only that an error was caught: which process runs afterwards, what the database
holds, whether a message was sent once, which version is installed, what the owner is told. They
include killing the core or an agent mid-task (SIGKILL), a hung core (SIGSTOP), stale sockets and
locks, pid reuse, a second app copy, a moved or translocated app, Chrome restarting mid-task,
retired models, refused keys, rate limits, unreadable provider replies, the network going down,
sleep, low disk space, failed migrations, tampered updates and interrupted installs.

## The acceptance gate

v18 is released only when its acceptance criteria pass. `tests/acceptance.json` lists, for each of
the 19 criteria and 22 fault cases, the tests that show it and the CI job they must pass in
(Linux, Linux with a display, macOS). In CI every test run records its results
(`scripts/ci-test.sh` with `tests/helpers/results-reporter.mjs`), and the final `acceptance` job
runs:

```bash
node scripts/acceptance.mjs --results artifacts/results
```

It fails when any listed test is missing, skipped or failing in its job, or when anything failed
anywhere. Because the release workflow runs the verify workflow first, a failed gate means no
release. `node scripts/acceptance.mjs --lint` checks that every listed test exists and that
[docs/v18/ACCEPTANCE.md](v18/ACCEPTANCE.md) shows the current list (`--doc` rewrites it).

## Resource measurements

```bash
node scripts/measure-resources.mjs --out resources.json
```

starts the released 17.1 core and this build on the same machine, in the same run, alternating
rounds, and measures: cold start to a working agent host; idle memory (RSS) and CPU of the core
and agent host over 30 s; latency of 40 sequential tasks (median and p95); a burst of 200 tasks;
and 30 s of sustained load at 20 tasks a second (peak memory, growth, CPU). Figures are medians of
the rounds. It fails when v18 is materially worse than 17.1: idle memory over 1.15× + 15 MB, idle
CPU over +1 point, cold start over 1.5× + 1 s, median latency over 1.5× + 25 ms, throughput under
1/1.5, peak memory over 1.15× + 20 MB, or memory growth over 1.5× + 20 MB.

CI runs it on GitHub's Ubuntu runners; the report's `machine` field says where the figures come
from. **They are not measurements of the owner's M4 MacBook Air.** On a Mac, run the command above
from a source checkout to measure there.

## The accelerated week

```bash
node scripts/evaluate-v18.mjs --out evaluation
```

runs seven simulated days (12 s each) of research and message-sending tasks through the real core,
supervisor, two supervised workers and the real provider adapters, against two fake providers and
a fake outbox, while injecting faults: worker and core kills, rate limits, a network outage, lost
answers, a retired model, HTML replies, the machine sleeping (every Operator process stopped), and
a refused key. Operator's waits are divided by 10 to fit. Every result is checked against ground
truth. It reports completion rate, verified success, false completions, recovery success and the
time to recover after each fault ends, duplicate and missing side effects, injected and unplanned
crashes, unresolved failures, model cost (at simulated prices) and peak memory, and fails on any
false completion, duplicate or missing message, unplanned crash or unresolved task. It is a
controlled simulation, not a record of real use.

## CI

`.github/workflows/verify.yml` runs on every pull request and before every release:

- **browser** (Ubuntu): Rust build and tests, syntax and contract checks, the full suite, the
  end-to-end tests, the upgrade tests against the released builds, resource measurements, the
  accelerated week, the agent benchmark and the v16 resolution week.
- **app-linux** (Ubuntu with a display): the native app starts, idles, quits and restarts; v16
  updates to a v17-style bundle and back.
- **native** (macOS): the signed app bundle, installed in /Applications, starts on its bundled Node
  and recognises itself as the installed copy; v16 to v17 and 17.1 to this build, with signed
  bundles and code-signing checks; the Chrome bridge, Chrome restarts and the desktop/side-panel
  parity test against Chromium.
- **acceptance**: the gate above.
