# Operator · 18.1.0

Your personal AI operator, as a Mac app of its own. **Autopilot** takes over your whole screen and works like you would, with the mouse and keyboard, across any app. Background agents run browser, research, communication, development and tool tasks in parallel. Operator also plans and verifies file operations, inspects Mac apps by name, and checks Mail and Calendar.

[Chrome extension](https://github.com/anant-x/operator/releases/download/v18.1.0/Operator-v18-extension.zip) · [Mac app (Apple silicon)](https://github.com/anant-x/operator/releases/download/v18.1.0/Operator-v18-mac-arm64.zip) · [Full project](https://github.com/anant-x/operator/releases/download/v18.1.0/Operator-v18.zip) · [All releases](https://github.com/anant-x/operator/releases) · [Run the tests](#verify-the-build)

**With the Mac app, use Connect Chrome** (Connections → Google Chrome) instead of the zip: it sets up the extension copy that connects to the app and updates with it. The zip is for using the extension on its own: unzip it, open `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and select the unzipped `Operator-v18-extension` folder (the one containing `manifest.json`). Autopilot needs the Mac app or the full project, because the extension alone cannot control your screen.

## For Hong Kong AI Agents Challenge judges

Operator does student admin in your own browser and asks you before risky clicks. The entry is about that
approval gate, on a mock student portal with English and Chinese buttons.

**This is on a branch.** The gate described here is in [pull request 16](https://github.com/anant-x/operator/pull/16), not
in the public 18.1.0 download.

- **The rule:** [`packages/routing/consequence.js`](packages/routing/consequence.js). Code decides what has to stop, not the
  model. Only labels that clearly look, move around or back out run without asking. Anything else asks.
- **The proof:** [`tests/e2e/safety-gate.test.js`](tests/e2e/safety-gate.test.js). It runs the real service, extension and
  browser, and counts what the portal's server saved. Declined is 0 changes, approved is exactly 1.
- **How often it is wrong:** on 72 labels sampled from Moodle's own wording, and sorted by Claude before the rule was
  written, it missed 0 of 34 risky ones and asked needlessly about 16 of 38 harmless ones. The labels are in
  [`tests/fixtures/button-labels.js`](tests/fixtures/button-labels.js).
- **With a live model:** [one early run](scripts/demo/results/2027-01-01-live-model.json), before the rule above got
  stricter. 30 tasks started, 9 were cut off by a usage limit, and the 21 that finished all passed. Nothing was saved
  without approval in any of the 30. One model, one mock portal.

Run the gate tests with Node 22 and Rust installed: `npm ci`, then
`cargo build --release --locked --manifest-path native/operatord/Cargo.toml`, then
`node --test tests/security/gate-labels.test.js tests/e2e/safety-gate.test.js`.

**Limits.** It has not been tried on a real student portal. It asks more often than it needs to. It reads labels, so a button
that says "View" and does something else gets through. Tick boxes, tabs and plain links don't ask. Tasks started in the
Chrome side panel use the extension's own mode, which is autonomous by default.

**What is reused.** Operator existed before this challenge. It was written with a lot of help from Claude Code. It runs on
Chrome, Node.js, Tauri, SQLite and other open-source libraries, and uses AI models from other companies.

## One browser engine, smarter routing (v18.1)

In 18.0, "play krillion and beat high score" typed in the app went to the Tools agent. Gemini 3.8
Flash then reported an overload, and the task sat at **In progress**. The same command worked from
the Chrome extension. 18.1 removes the difference between the two interfaces:

- **Routing looks at what is around the command, not just its words.** The command center weighs
  the tabs open in Chrome, the app in front, web addresses and sites it knows (browser games
  included), the keyword rules from 18.0, and the choices you made before. It shows why ("Krillion
  is open in Chrome"). When it is unsure it says so and lets you pick, and it remembers your pick.
  A site that is already open is the target: the agent works in that tab instead of opening another.
- **One browser engine.** A browser task started in the app runs on the extension's engine, the
  same one the side panel uses, with its game players, screenshots and completion checks, in your
  Chrome. An extension from before 18.1 keeps using the app's own Chrome agent until it updates
  (it updates with the app).
- **One set of models.** The extension plans each step with the app's models: the same keys (in the
  keychain), fallback order, circuit breakers and spending limit. Tasks from the app always do.
  Side-panel tasks do too, unless you picked a model, your own backend or a compatible server in
  the extension's settings, which stay yours. If the app is closed, side-panel tasks use the extension's
  own key, when one is set, as before.
- **Statuses that say what is happening.** An overloaded, rate-limited or briefly unreachable
  provider is retried in place up to six times (2 s to 60 s apart). The task shows **Retrying**,
  which provider, and when it tries next. After that, or for a problem that will not pass by itself
  (a refused key, a used-up quota or budget), it shows **Failed** with the reason and what to do. A
  task waiting for you says for what: **Needs a site**, **Needs you**, or waiting for Chrome.
- **Live progress and the tab in view.** The app's task list shows the step, what the agent is doing,
  which model answered and **Controlling tab: Krillion (krillion.io)** with a **Show tab** button.
  The side panel marks tasks that came from the app.
- **One history.** Tasks from both interfaces are kept in the extension's task history. Tasks from
  the app are also in Operator's queue and journal. A retried app task continues the same
  conversation in Chrome.
- **The same protections.** A task from the app uses only sites you allowed for the app. Otherwise it
  waits, with an **Allow** button in both windows. Every action that sends, submits, buys, deletes or
  touches account security is decided by the app's approval rules and journaled. The side panel can
  decline such an action but cannot approve it, and the extension's own policy still applies on top.
  A move in a browser game counts as harmless only when the page shows an open round and the answer
  box, never because the model says so.

The same command submitted through both interfaces is compared end to end in
`tests/e2e/browser-parity.test.js`: one real Chromium, the real daemon, native host, extension and
engine, a local stand-in site and a scripted model. Krillion, Gemini and your own accounts were not
used in these tests.

## Reliability and self-healing (v18)

Open Operator, connect Chrome once, add an AI provider once, then use it. When something breaks,
Operator finds out what, repairs what it safely can, and explains what is left. v18 adds no new
agents; it makes the existing ones keep working. What changed, and why ([the investigation](docs/v18/PLAN.md)):

- **One installed copy runs the show.** A second copy (a new download left in Downloads, a copy
  macOS runs from a temporary location) no longer takes over the background service, repoints
  Chrome or updates itself instead of the installed app. Extra copies are archived, never deleted.
- **A stuck or crashed background service recovers by itself.** Its lock records who holds it, so
  a hung, crashed or stale service is identified and replaced, and only a process proven to be
  Operator's is ever stopped. Agents no longer outlive a crashed service. After repeated crashes it
  starts in safe mode and says why.
- **Models that disappear are replaced, not retried forever.** Operator reads which models your
  key can use, classifies every provider error (retired model, refused key, quota, rate limit,
  outage, unreadable reply) and acts on what it means. It never switches to a more expensive model
  without your permission. Model settings are one shared configuration that running agents pick up
  without a restart. Gemini tool calls keep their thought signatures.
- **Chrome stays connected through updates and moves.** The program Chrome starts finds the
  installed app every time, the extension updates with the app, heartbeats notice a silent
  connection, and **Repair Chrome Connection** fixes the rest.
- **Tasks ride out the network dropping, sleep and restarts** without using up their attempts, and
  an action whose result was lost is never repeated blindly.
- **Updates are transactions**: verified, space-checked, rehearsed, proven healthy or rolled back.
  A failure caused by something outside the new version no longer rolls it back.
- **Health Center**: ten components checked from real state, Repair All, a recovery journal, and a
  redacted diagnostic report.

Documentation: [Installation](docs/INSTALL.md) · [Architecture](docs/ARCHITECTURE.md) ·
[Troubleshooting](docs/TROUBLESHOOTING.md) · [AI providers](docs/PROVIDERS.md) ·
[Chrome](docs/CHROME.md) · [Updates](docs/UPDATES.md) · [Security model](docs/SECURITY.md) ·
[Testing](docs/TESTING.md) · [Migration](docs/MIGRATION.md) · [Known limitations](docs/LIMITATIONS.md) ·
[Acceptance criteria and their tests](docs/v18/ACCEPTANCE.md)

All of this is tested against local stand-ins for providers, sites and app copies; no test uses
your real accounts. See [Testing](docs/TESTING.md) for what is and is not covered.

## Your own Chrome (v17.1)

Browser tasks now run in the Google Chrome you already use, in background tabs, signed in as you. There is no separate browser profile and no second login to Canvas, WhatsApp Web or anything else.

**Connect it once.** In Operator, open **Connections** and click **Connect Chrome** (the menu-bar palette and `operator://connect-chrome` do the same). Operator puts its extension in `~/Library/Application Support/Operator/Chrome Extension`, registers its native-messaging host with Chrome, opens `chrome://extensions` and shows the folder. Turn on Developer mode and drag the folder onto the page (or click **Load unpacked** and choose it). The card turns to **Connected** within seconds. From then on the extension updates itself with the app and reconnects by itself whenever Chrome or Operator restarts.

**Then allow the sites agents may use.** Add them on the same card (for example your school's Canvas address) or from the extension's side panel; there is a one-click button for WhatsApp Web. Agents cannot open, read or act on any other site. Only you can allow a site.

How it works and what protects it:

- **The bridge.** App and agents → operatord → the native-messaging host Chrome starts → Operator's extension → your tabs. Chrome starts the host only for Operator's extension ID, which a fixed key in the extension's manifest sets. On top of that each Chrome profile is paired once: Connect Chrome opens a ten-minute window, the extension that connects in it receives a random secret, and only a hash of the secret is kept in `~/.operator/chrome`. Every later connection proves itself with it. **Disconnect** removes the host registration and every pairing, and a connected browser is cut off within seconds.
- **Background tabs, several at once.** Each agent opens its own tabs in an "Operator" tab group without bringing them to the front, reads pages as structured text and acts on elements by id, so it does not need the tab on screen. Several browser tasks run at the same time; two agents never act in the same tab at once. Agents can read the tabs you already have open on allowed sites and the page you are looking at, but cannot close, move or bring forward tabs they did not open.
- **One queue and one memory.** Tasks started from the app, the command window, automations or the extension's side panel go into the same queue in operatord. The extension's memories are merged into Operator's.
- **Verified actions.** Anything that sends, submits, buys, pays, deletes or touches account security is classified by the harness from the page itself, whatever the model says, and goes through your approval rules. Each action is journaled and then checked on the page; an action that shows no effect counts as failed. A task is complete only after an independent check of what the tools actually returned.
- **Downloads.** Files download through Chrome with your session into `Downloads/Operator`, and each is confirmed on disk by size and SHA-256.
- **The stop.** Option+Shift+Command+9 stops browser actions in Chrome as well: operatord refuses every call that acts until you resume. Reading still works.
- **When Chrome is closed,** browser tasks wait and continue when Chrome opens. You can instead let them run in Operator's separate browser (Connections → "When Chrome is closed"); that browser has its own profile and is signed out of your sites unless you signed in there.

Coming from 17.0, the update turns the separate background browser off once (you can turn it back on in Settings). Its profiles and sign-ins stay on disk, and tasks that name a profile still use it.

## The native app (v17)

Operator now has its own window, Dock icon and app menu instead of a browser side panel. When you close its windows it stays in the menu bar and keeps working. Start it from Applications, Spotlight or Launchpad, or turn on **Open at Login** in the menu-bar menu. Only one copy runs: opening it again brings the running one forward. The app is built with Tauri on the same Rust core (operatord) and Node agent host as before. It ships with its own Node runtime, so the Mac needs no Node installation.

- **Eleven sections:** Overview, Command, Autopilot, Agents, Automations, Life, Knowledge, Skills, Connections, Activity and Settings. Each one reads live from the core and none shows sample data. Command+K searches the sections, Command+1 to Command+0 jump between them and Command+N opens another window. Windows resize and go full screen, and everything works from the keyboard. Settings offers obsidian, dark, light and system themes and lets you change or turn off the global shortcuts.
- **Command window:** Option+Space opens a floating command window from any app. Type a command, hold Option+Shift+Space to speak it, or paste a screenshot or attach files. Before anything runs, the window shows where the command will go. That can be an answer from what Operator knows, Autopilot on this Mac, a background agent (browser, research, communication, development or tools) or a schedule, such as "every weekday at 9 summarize my unread email". The routing follows fixed rules and spends no model call. Every task it creates passes the same authorization checks as any other.
- **Stop everything:** Option+Shift+Command+9, **Stop Everything** in the menu bar, or an `operator://stop` link halts Operator. The core enforces the stop, whatever a model or an agent asks: no task is handed to an agent, every action the authorization check sees is denied, no lock is granted, and running tasks are asked to hand their work back. This lasts until you choose Resume.
- **Browser agents in the background:** since 17.1 they work in background tabs of your own Chrome (see [Your own Chrome](#your-own-chrome-v171)). A task can still ask for Operator's separate browser, with named profiles that keep their own sign-ins (**Connections → Browser profiles**). The core holds a lock on each profile, so an agent never opens one you are using, and you never open one an agent is using.
- **Many AIs:** Operator can use Claude, OpenAI, Gemini, DeepSeek, Grok, OpenRouter, Perplexity, Mistral and local models through Ollama. Keys are stored in the macOS keychain. If Claude Code or Codex is installed and signed in, turn it on under **Connections → Command-line assistants** and Operator can consult it. It only receives questions and returns text: it gets no tools, runs in an empty temporary folder and uses its own sign-in. A check counts as independent only when a model from a different vendor makes it.
- **Use Operator from other AI tools:** `apps/core/mcpServer.js` is an MCP server, and **Connections** shows the exact configuration to paste into another tool, such as the separate AI Council project. Through it, a tool can create tasks and read their status. It cannot approve anything, change rules or automations, or stop and resume Operator. It is limited to 30 new tasks an hour unless you change that, and reads memory only if you allow it.
- **Live operations:** Overview and Activity show agents, tasks, waiting decisions, problems, spending, and the CPU and memory of Operator's own processes, measured with `ps` (100% is one full core). Each task has a receipt built from the core's own records: its side effects, approvals, events and measured model calls. A figure the core did not record is shown as unknown, as is the cost of a model with no configured price. A task that reported success without independent verification is marked *reported*, not *verified*.
- **Performance modes:** balanced, battery, performance, or automatic, which uses battery mode when the Mac is unplugged. The modes set how many agents run at once and how often Operator checks the screen.

An installed v16 updates itself to v17 like any other update, with nothing to download by hand. The bundle id, the code-signing identity and the update key are unchanged, so macOS keeps Operator's permissions. Your data stays where it was: settings, browser profiles and sign-ins, memories, databases, keychain entries and pending tasks. v17 makes no database changes, so **Go Back to Previous Version** returns to v16 without losing anything.

## Autonomous resolution (v16)

v15 prepared solutions. v16 carries them out, and calls a problem solved only when the world shows it is. Every problem moves through **detected → prepared → executed → verified → resolved**, and the daemon refuses to mark one resolved without a passing check against the world. A generated file, a draft or an agent saying "done" never resolves anything; preparation is counted as preparation.

Modules act through typed **application actions** (GitHub, Google Calendar, Gmail, and connectors Operator builds). The harness holds their credentials in the keychain; a model never sees a token. Each change is authorized by your policy at that moment, journaled once under a key, read back from the application, and settled from the application's own records if an answer is lost, so it is never repeated.

| Problem | What Operator does | Resolved when |
|---|---|---|
| Your pull request's checks fail | Reads the failing logs, fixes the code in a working copy, runs the tests and pushes to the pull request's branch (under a `code.push` rule or your approval) | CI passes on the commit Operator pushed |
| An issue assigned to you goes stale | Implements it on an `operator/*` branch and opens a pull request with CI green | The issue is closed or unassigned |
| Two events overlap | Moves the event you organize, that nobody else attends and that matters less, to the nearest free time | The calendar shows no overlap |
| A message needs an answer | Replies in the same conversation after you approve the exact text, then waits for the answer | The reply is delivered; the wait ends when they answer |
| A duplicate charge | Emails the merchant a refund request you approve | The refund is on your statement: the confirmed saving |
| A subscription price rise | Compares plans; with `finance.allowSubscriptionChanges`, makes the downgrade in your signed-in browser, stopping before anything that charges | A lower charge appears |
| A night with nowhere to stay | With `travel.allowBooking` and `maxNightly`, books within the limit | The booking confirmation arrives |
| An internship that fits | Prepares the application and applies by email (or the form, with `career.allowSubmit`), then follows up | A reply, or the application receipt |
| An assignment due | Books study sessions at free times before the deadline, asking once for all of them | You hand it in |

- **Money needs an explicit policy.** A payment or purchase is allowed only by a rule that names the merchants, a currency and a maximum amount, for a request that states its amount. Money is never approved in bulk, by a remembered approval or by a default.
- **It builds the tools it lacks.** An agent that needs an application Operator cannot reach records the capability. An API, research or development agent then proposes a declarative connector. The daemon normalizes it (HTTPS, a public host, its own key, every change verified by a read). Operator tests it in isolation, never sending a request before your key is stored, and lists it in the Life tab. **Only you can enable it.** A generated connector cannot raise its own permissions or move to another host. The capability counts as acquired when the connector is enabled, not when a spec exists.
- **It finds problems no module was written for.** Every few hours a model looks across your open items, goals, courses and failed tasks. A finding becomes a problem only if it cites records it was shown and is not already handled. Problems without a module get a plan the same way, and are resolved by the world as well.
- **It learns from its forecasts.** Each module's predicted success is compared with what happened (Brier score). After five verdicts, plans are scaled by the module's calibration. Decisions from a scenario analysis are reviewed a month later against what followed.
- **Honest numbers.** Time and money are reported as estimated *and* confirmed (from evidence or from you). Interruptions count every question you were asked, the engine's and the agents'. The Life tab shows work done in the world apart from work prepared.

### Measuring it

```bash
npm run eval:week
```

This replays a week of these situations in under a minute under the real daemon, engine, modules, agents, policies and checks. The models are scripted, and GitHub, Calendar, Gmail and the bank statement are fakes. It kills the daemon with SIGKILL midweek, loses Gmail's answer to a send, and restarts the host. It fails on any false resolution, wrong outcome, duplicate side effect or failed recovery, and it runs in CI. It is not seven days of elapsed time, and its report says so. `--real-models` runs the same week with your configured models doing the work.

```bash
node scripts/evaluate-week.js --real
```

This watches your own Operator for seven days. Every hour it records the daemon's health, the engine's ticks and errors, problems by status, outcomes (estimated against confirmed) and every resolution with the checks behind it, in `~/.operator/evaluations/`. At the end it reports uptime, stalls and any resolution without world evidence. Run it again with the same `--file` to continue a week after a restart; `--report FILE` prints the report at any time.

**Not in v16:** a mobile command center, voice control, cross-device continuity and simulations are not built yet. Browser work (subscription changes, form applications) uses your signed-in browser through the existing browser agent. There are no separate persistent browser workers.

## Personal intelligence (v15)

Operator keeps an understanding of your life and works on its problems without being asked. It is measured by what changes for you (time saved, deadlines kept, money recovered, interruptions avoided), not by how much machinery runs.

- **A world model.** The core keeps entities (you, your goals, skills and interests, courses, people you correspond with, projects, trips, applications, subscriptions, documents) and the relations between them. It is updated from your connectors and from the profile you write, and you can tell it more or correct it in the **Life** tab. What you say about yourself is never overwritten by what Operator infers.
- **Permanent objectives.** Objectives such as "Never miss a university deadline" survive restarts, run on a cadence and generate work: a module check, or a recurring task. Operator can propose objectives (for example from work you repeat every week); a proposal stays off until you accept it or a standing rule allows it.
- **A problem-solving loop.** Twelve modules watch the same shared state and report problems, risks and opportunities: **university** (deadlines and exams coming up, missed work, several deadlines in 48 hours), **career** (postings that fit your goals, applications nobody answered), **communication** (messages waiting too long, weighted by who sent them), **schedule** (overlaps, slipped commitments), **finance** (duplicate charges, price rises, subscriptions worth a review, new large charges and bills, from your bank's CSV exports), **travel** (trips to prepare, nights with nowhere booked, passports that expire too soon), **development** (failing checks, review requests, commits that exist only on this computer), **maintenance** (disk space, old downloads, rejected tokens, connectors and tasks failing the same way), **retrieval** (an agent's question your records already answer, plus **Ask** in the Life tab), **opportunity** (scholarships, hackathons and events that fit you), **decision** (weighted scenario analysis) and **workflow** (work you repeat, turned into skills and automations). The daemon deduplicates what they report. The engine then ranks each one by importance, urgency and the objective it serves. It chooses a solution by expected value (confidence × value × (1 − risk), adjusted by each skill's track record), asks other models when the choice is close and the problem matters, and delegates a keyed task graph to the agents or runs one of Operator's own journaled actions. Finally it **verifies the outcome in the world**: the file exists, the commitment was recorded, the duplicate is gone. The agents' word is not enough. A failed attempt moves on to the next way, and a solved problem is watched; if it comes back, that counts against the solution.
- **Crash-safe and concurrent.** Problems are leased like tasks. An engine that dies is replaced exactly where it stopped. Every side effect is keyed, so repeating a step never creates a second task or runs an action twice, and two engines never work on the same problem.
- **Your authority, enforced by the daemon.** Preparing work (plans, drafts, comparisons, reports) runs without asking by default. Anything else (sending, deleting, buying) goes through your standing rules; without one, Operator asks once in the Today tab and acts only on your yes. Purchases, credentials and agents' questions always come to you. A deny rule always wins. When you have approved the same kind of work three times and never refused, Operator offers a standing rule; it never adds one itself. None of this is decided by a model.
- **It learns.** Each solution that worked becomes a versioned skill: its steps (as templates, not one problem's words), prerequisites, verification, the failures seen on the way and the recovery that worked. Every use is a run, and a version that keeps failing is degraded so the next option is preferred. Work you repeat (the same request three times, or the same kind of inbox item accepted three times) becomes a proposed automation, off until you switch it on.
- **Outcomes.** Time saved, money saved, problems resolved and failed, missed and late deadlines, task reliability, interruptions and unnecessary ones (refused or ignored), recurring problems and autonomous success, each compared with the previous week, at the top of the Life tab. Time an automation saves is counted when it runs, not when it is proposed.

Configure it in the `intelligence` section of `~/.operator/connectors.json` (all optional):

```json
{
  "intelligence": {
    "profile": { "name": "Sam", "university": "State University", "program": "Computer Science", "year": 2,
                 "goals": ["Land a machine learning internship for next summer"], "skills": ["Python"], "interests": ["robotics"] },
    "autonomy": "prepare",
    "finance": { "statements": ["~/Documents/Bank exports"], "reviewAbove": 60, "alertAbove": 200 },
    "development": { "repos": ["~/code/my-project"] },
    "communication": { "replyWithinHours": 24, "allowSend": false },
    "maintenance": { "minFreeGb": 10, "oldDays": 30 },
    "disabled": ["travel"]
  }
}
```

`autonomy: "ask"` makes Operator ask before preparing anything too. `modules` lists the only modules to run, `disabled` the ones to skip, and `minScore` (0.45) sets how important a problem must be before Operator acts on it. `OPERATOR_INTELLIGENCE=0`, or `"enabled": false` in this section, turns the engine off. Without a model provider the modules still detect problems and Operator's own actions (saving a skill, proposing an automation) still run; the agents, research, decisions and answers need one.

## The persistent core (v14)

Operator now runs on **operatord**, a local Rust daemon (Tokio, SQLite in WAL mode) that keeps working with the browser panel closed. The Mac app bundles it; from source, build it with `cargo build --release --manifest-path native/operatord/Cargo.toml`, and `npm run app` (or the older browser launcher, `npm run desktop`) starts it.

- **One source of truth.** Tasks, dependency graphs, priorities, leases, resource locks, the action journal, approvals, standing rules, memory and the inbox live in one database. Every change and its event are written in the same transaction, so subscribers resume from a sequence number after a crash without gaps.
- **Authenticated local IPC.** A Unix socket readable only by your user, a peer UID check and a per-run token. Agents get an agent token; only the owner token (the panel) can decide approvals, change rules or automations, or correct memory. Authorization is decided by the daemon from your rules, never by a model.
- **Concurrent agents.** The daemon supervises an agent host that runs browser agents (separate contexts), desktop agents (one physical mouse and keyboard, serialized by a lock; extra Xvfb displays on Linux with `OPERATOR_VIRTUAL_DISPLAYS`) and API, research, communication and development agents (`OPERATOR_BROWSER_AGENTS`, `OPERATOR_TOOL_AGENTS`). A blocked task frees its slot and locks, so the rest continue. Tasks delegate subtasks and wait on them.
- **No double sends.** Consequential actions go through the journal. If a worker dies mid-action the outcome is marked uncertain, and the next worker must check and reconcile before anything is repeated.
- **Models.** Anthropic, OpenAI, Gemini and a local OpenAI-compatible server (`OPERATOR_LOCAL_MODEL_URL`), with routing, fallback, cost and latency tracking, data boundaries, consultation of a second model and an independent verifier: a completion claim is accepted only when a verifier finds it backed by the tool log. The verifier is a different provider whenever more than one is configured. Keys come from the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) or the OS credential store (service `operator`, account `anthropic`, `openai`, `gemini`, `github`, `canvas` or `sync`, for example `security add-generic-password -s operator -a anthropic -w`). Keys are never written to Operator's files.
- **Desktop awareness.** Every 5 seconds (`OPERATOR_MONITOR_SECONDS`, 0 turns it off) the selected display is captured locally and compared with the previous frame. Only when something changed is the changed region read: OCR (Vision on macOS, tesseract on Linux), plus the focused window's Accessibility context on macOS and the browser's active tab. Frames never leave the machine. Redacted text becomes screen events that automations can act on.
- **Knowledge.** Episodic, semantic, procedural and preference memories with provenance, confidence, corrections and contradiction handling, full-text and vector search, and last-writer-wins sync between devices through the workspace API.
- **Proactive.** Connectors for GitHub, Canvas, calendars (ICS), RSS feeds and a documents folder, configured in `~/.operator/connectors.json`, keep an inbox ranked by urgency. Each item can suggest a next step: **Do it** runs it once, **Always** makes it automatic. You also get desktop notifications (with quiet hours) and a daily briefing in the Today tab.

`operatord status`, `operatord stop` and `operatord paths` inspect the running core.

### Remote workers

Agents on another machine can take work from your core. They connect over TLS 1.3 to a self-signed certificate that the device pins by fingerprint, and each device has its own revocable token.

1. On the machine with the core, start it with a remote listener: `OPERATOR_REMOTE_LISTEN=0.0.0.0:7443 npm run desktop` (or `operatord run --remote 0.0.0.0:7443`).
2. Pair a device: `operatord remote pair laptop --host 192.168.1.20`. It prints a one-time pairing JSON with the address, the certificate fingerprint and the device token. The core keeps only a hash of the token. By default a device may run `api`, `research`, `communication`, `development` and `browser` tasks. Add `--kinds api,desktop` to choose; `desktop` is never included unless you ask for it.
3. On the other machine, run `node apps/core/remote.js join '<pairing JSON>'`. The token goes to the OS credential store (account `remote`); `~/.operator/remote.json` holds only the address, fingerprint and kinds. Then run `node apps/core/remote.js run`. It needs its own model keys and starts the agents it can run among the paired kinds.
4. `operatord remote list` shows devices. `operatord remote revoke DEVICE_ID` closes the device's open sessions immediately, stops its workers and puts their tasks back in the queue for another worker. The device cannot reconnect.

The daemon limits what a device can do, whatever its agents are told. A device can call 34 worker methods and nothing owner-only. Its worker ids and locks must carry its own prefix. It can see and act on only the tasks it leased and their subtasks, and the approvals, journal entries, conversations and messages that belong to them. It cannot read or write your memory, create top-level tasks, change rules or automations, or subscribe to other events. Subtasks a device delegates must be kinds it was paired for, and they run only on that device, so they cannot hand work to your local agents; revoking the device cancels them. Tasks that drive your own screen (`input.display: "physical"`) or that set `requirements.local: true` are never leased to a device. To send a task to one device, set `requirements.device` to its id. Remote connections are capped at 64, and a failed handshake is delayed.

## Talk to it like a person (v13)

- **One conversation.** Every message goes to the chat on screen. *"Log in to WhatsApp and text Ada hello"* then *"now tell her I'm on my way"* is one job: the second message sees the first, works in the same tab, and never starts over. Messages sent while it is working redirect it on the next step. Press ✎ (New chat) to start fresh.
- **No check-ins.** The default permission mode is **Full autonomy**: it sends messages, submits forms and moves between sites by itself. Only spending money, typing passwords or card numbers, and deleting accounts stop for you. *Ask Every Time*, *Trusted sites* and *Read-only* are still in Settings.
- **Logins and QR codes.** When a site needs you (WhatsApp Web QR code, CAPTCHA, 2FA), Operator brings the tab to the front, tells you what to do, re-checks every 0.5 s and carries on by itself the moment you're in. No "reply done".
- **Waiting without wasting steps.** `wait_until` re-checks the page every 0.5 s until text appears, disappears or the page changes; `reload` refreshes stale pages. Autopilot's `watch_screen` does the same for the whole screen.
- **Embedded frames.** Text and controls inside iframes (course players, embedded forms, documents) are shown to the browser agent read-only. To act inside one, it opens the frame's page. Captcha, payment and sign-in frames are never read.
- **Pause / Resume work.** Looking at Operator's tab no longer pauses it, and Resume continues the conversation you're viewing.

## Autopilot

Autopilot is a full-screen computer agent built on Claude's computer-use tools (`computer_toolset_20260801`, Claude Opus 5.5 by default). It looks at your display, then clicks, types, scrolls, drags and presses shortcuts on its own until the goal is done. You can ask it to download files, tidy folders, work through Canvas, play browser games, research and compare, fill forms or move data between apps.

- **Autonomy:**
  - *Full* (default) acts alone.
  - *Balanced* asks before it sends, submits, deletes or changes accounts.
  - *Supervised* asks you to approve every input.

  In every mode, purchases and credentials always come back to you, so a web page cannot trick it into spending money or leaking logins. It also never types into password fields. These rules are enforced by Operator itself on every keystroke, not left to the model (see [Standing policy](#standing-policy)).
- **Done means checked:** Autopilot only reports success after it calls `task_complete` with evidence and a separate verifier looks at a fresh screenshot and agrees. Files it said it downloaded must still exist, unchanged. If the verifier disagrees twice, the run ends as *Not confirmed* instead of *Complete*, and a run that just stops talking ends as *Needs you*.
- **Stop instantly:** hold <kbd>Esc</kbd> (macOS), press **Stop**, or use **Pause all** or its shortcut. Every run also has a time limit and a spending cap, and the panel shows live cost.
- **Speed:** each turn can batch several actions, and a fresh screenshot comes back automatically after the last one. The `open` tool launches apps and URLs directly. Pick a depth (Quick → Meticulous), a model (Opus, Sonnet or Haiku) and optional Turbo (Opus fast mode).
- **Tools beyond the mouse:** `download_file` streams straight to `~/Downloads/Operator` (stopped at the size limit, never overwriting a file), `save_screenshot` saves the screen or a region, and `remember` / `recall` keep facts in `~/.operator/autopilot-memory.jsonl`, an append-only log with no size cap. Each run starts with the memories most relevant to its goal, and finished runs are remembered too. Secrets are refused. It asks you when it needs information, a CAPTCHA or 2FA.
- **Queue and recovery:** goals you send while it is busy wait in a queue (up to 10) and run in order. Stopping pauses the queue. If the launcher crashes or the computer restarts mid-run, the panel offers to **Resume**, continuing from the saved transcript without repeating actions that may already have happened, or to discard it. Your API key is never written to disk.
- **Live view:** a mirror of what it sees, a click indicator, its reasoning summary, and a full action log.
- **Conversation:** type in the box while it works to redirect it; your next goal continues the same conversation until you press **New conversation**.
- **Coursework:** it will organise, download, research, explain and draft. It asks before submitting anything graded. Follow your school's academic integrity rules.

### Run Autopilot

1. Open the Operator app. From source, run `npm ci && npm run app` (macOS, or Linux X11 with `xdotool` and ImageMagick installed).
2. Add your Claude key: in **Settings** choose *Anthropic (Claude)* and paste it, or sign in with `ant auth login`, or export `ANTHROPIC_API_KEY` before launching.
3. On macOS, allow **Screen Recording** and **Accessibility** for Operator when asked (Settings → Permissions shows what is granted).
4. Open **Autopilot** (Command+3), describe the task, and press **Start Autopilot**. With *Hide Operator while it works* on, the Operator window hides so Claude sees your desktop. It comes back when Claude needs you.

Screenshots of your display go to the Anthropic API while a run is active. Close or hide private windows first.

### Standing policy

Create `~/.operator/autopilot-policy.json` to decide in advance what Autopilot may do in *Full* mode. Every field is optional:

```json
{
  "autoApprove": ["send", "submit"],
  "blockedDomains": ["example-casino.com"],
  "allowedDomains": [],
  "protectedApps": ["Terminal", "System Settings", "Keychain Access"],
  "maxDownloadMb": 500,
  "maxActionsPerMinute": 120
}
```

- `autoApprove` lists the approval categories that need no prompt in *Full* mode (`send`, `submit`, `delete`, `account`, `other`). `purchase` and `credentials` are ignored here: they always ask.
- With `allowedDomains` set, opening or downloading from any other site asks first. `blockedDomains` are refused, subdomains included.
- Regardless of the file, Operator asks you before it types a card number, an API key or private key, or a command such as `rm -rf` or `sudo`, before it presses shortcuts that quit, lock or shut down the computer, and before it opens a protected app.

To use a model that is not in the picker, set `OPERATOR_AUTOPILOT_MODELS` to a comma-separated list of model ids before launching. Unknown models are budgeted at the highest known price, so the spending cap stays safe.

**Get a second opinion:** In Autopilot, choose **Ask ChatGPT**. Edit and copy the handoff brief, then paste it into your ChatGPT conversation. You can separately preview and copy the latest captured screen image. The handoff opens ChatGPT but doesn't send anything on your behalf, and it doesn't attach the full action log or your provider key.

## Choose a workspace

| Mode | Where it works | What to expect |
| --- | --- | --- |
| Background, the Chat default | New inactive browser tab, reused for follow-ups | Include the site in the goal. You can watch its tab at any time; it keeps working. Browser profiles still share site logins across their tabs. |
| Current tab | Selected page | Use this for an open form, WhatsApp Web conversation or page-specific watch. The task may change this page. |
| Screen tools | Mac launcher only | Run a local capture test, preview one selected window or watch for text without bringing it forward. A watch samples OCR roughly every ten seconds for up to ten minutes while the dialog stays open. Closing the dialog stops the watch. |
| Vision fallback | Foreground app on the selected display | Sends screen images and recognized text to your configured vision provider. Each input and approved app switch needs a native review. Use this when you can give Operator the desktop. |

**Pause all** blocks new jobs and pauses running browser work in this profile. The extension shortcut is Command+Shift+9 on Mac or Ctrl+Shift+9 on other platforms, subject to browser shortcut availability. The Operator app also registers Option+Shift+Command+9 (Stop Everything) when available. Unlocking lets scheduled and queued work continue. Manually resume paused tasks. Input already sent cannot be recalled. A website can still open pop-ups, timers may slow in hidden tabs and a browser approval may need attention.

## Install the Mac app

[Download Operator.app for Apple silicon](https://github.com/anant-x/operator/releases/download/v18.1.0/Operator-v18-mac-arm64.zip). It runs on macOS 14 or newer. It is signed with Operator's own release certificate, not notarized by Apple. The first time, open it, then choose System Settings → Privacy & Security → Open Anyway (on macOS 14, right-click → Open also works). From then on it installs signed updates by itself. Node.js is included. Browser agents work in your Google Chrome once you click **Connect Chrome**; the optional separate browser uses Brave from Applications when it is installed, or another Chromium you name with `OPERATOR_CHROMIUM`. The app and a copy run from source share the default profile, so use one at a time. To build it yourself instead, run `npm ci` and `npm run build:mac` from reviewed source (this needs Rust and Xcode's command-line tools).

**Settings → Permissions** reports what macOS has granted the running helper. macOS treats builds signed by different identities separately. Use **Screen tools → Test capture** to capture only a generated test window and verify OCR without an AI account. Use **List windows & displays** to choose a monitor or review allowed app destinations for the next task. Screen Recording and Accessibility are controlled by macOS. Only grant them to a build you trust.

### Automatic updates

The Mac app keeps itself current. It checks the signed update feed shortly after it starts and every 15 minutes, downloads the newest build for your channel in the background (an interrupted download resumes where it stopped), and installs it when Operator is idle: no agent task running, no Autopilot run open and no keyboard or mouse input for ten minutes. After three days it installs even with agent tasks running (they are handed back and continue afterwards), though an open Autopilot run still waits. Meanwhile, **Install Update Now** in the menu or in **Settings → Updates** installs it right away.

- **Channels:** *Stable* gets a release every week with changes, or whenever the version is raised. *Nightly* gets every change merged to main. Both only ever see builds that passed the full test suite on Linux plus the macOS build and update tests. The release workflow will not publish anything else.
- **Signed twice:** every archive is signed with Operator's Ed25519 release key, bound to its build number and checksum, and the feed itself is signed and numbered so an old copy cannot be replayed. The app inside also carries the same code-signing identity as the installed one. The updater checks all of this with `codesign` before installing, and the same identity is what lets macOS keep Screen Recording and Accessibility granted across updates.
- **Nothing is lost:** API keys (in the macOS keychain or the browser profile), browser sessions, settings, memories and the SQLite databases all live outside the app, in the keychain and `~/.operator`. Before restarting, running agent tasks are handed back to the queue with their checkpoints and an open Autopilot run is saved as interrupted. The core then stops cleanly and the database is backed up. The new build's database migrations are first rehearsed on a copy of your data, so an update whose migration would fail is never installed.
- **Rolled back if it fails:** an installer outside the app swaps in the new version, then waits for it to prove itself. That means the right build is running, its core is up with its migrations applied, the agent host came back, every pending task is still there and the browser extension kept its identity. If any check fails, or the new version never reports back within three minutes, the installer puts the previous version back. It also restores the database backup when the new version had already moved it to a newer format. That build is then never offered again. **Go Back to Previous Version** in the menu does the same on request.
- The history in **Settings → Updates** shows what was downloaded, installed, refused or rolled back. The feed's own history is on the [`updates` branch](https://github.com/anant-x/operator/tree/updates).

Updating needs Operator in a folder it can write to, such as Applications, and not running from the disk image. Copies from before automatic updates (v14.0.0 and earlier) need one manual install of a newer download. Copies of v14.1 and later update themselves to the newest version.

For maintainers: run `bash scripts/release/setup-signing.sh` once on your own Mac. It creates the update key and the code-signing certificate, stores them as GitHub Actions secrets, and keeps a backup in a folder you choose. Until then, releases still publish but cannot update installed copies. The private key never leaves the Actions secrets and that backup. Replacing it later would mean everyone reinstalls once.

## Start with a desktop task

Open **Computer** in the dedicated workspace. Put sample files in `~/Operator Workspace`, choose **List workspace files**, preview and run. Try **Prefix files with date** to review individual destination names. **PDF table to CSV** expects a text-based table in `table.pdf`. Check the columns before using the output. Scans and complex layouts need another extractor.

Local recipes and JSON plans work without a model. The optional planner sends your typed goal to a configured direct provider. Review the generated steps before execution. Save a successful plan as a skill for manual replay. Saved plans may include literal text, so keep secrets out of them. Editing a plan invalidates its preview.

```json
[
  {"op":"write","path":"summary.txt","text":"Ready for review"},
  {"op":"read","path":"summary.txt"},
  {"op":"assertContains","from":2,"text":"Ready for review"}
]
```

**Permissions and recovery**

- Reads and fixed system checks run within the reviewed plan. The Mac command list is limited to `date`, `disk` and `system`. There is no free-form shell.
- New literal workspace files can share approval. Overwrites, moves and trash need review. Undo uses local snapshots in `~/.operator/snapshots` and refuses to replace later edits. These copies can retain sensitive data. Undo does not reverse external actions.
- Treat file, page and tool results as untrusted. A numbered `from` passes data to supported steps. It cannot create instructions or supply a command. Review derived writes and clipboard operations. Browser send detection depends on visible controls and site behavior.
- For a Mac task, try Finder selection, Mail unread count or Calendars first. Use `windows` then `controls` with an app and window title to identify named Accessibility targets. A plan can span apps. Only supported TextEdit and Notes text areas can share app approval. Review presses individually. A successful press alone cannot prove delivery.
- macOS may request Automation or Accessibility access. Apps and Shortcuts can take focus. Use the separate browser for background work. Use **Vision fallback** when structured controls are unavailable. It requires the foreground and can share sensitive screen data with your provider.

## Connect a local MCP server

Create `~/.operator/mcp.json` outside the repository. Replace this placeholder with an installed executable you trust.

```json
{"mcpServers":{"local":{"command":"/absolute/path/to/server","args":[]}}}
```

Preview `[{"op":"mcpList","server":"local"}]` to discover tools. Use `mcpCall` with a server, tool and JSON args. Review every launch and call. The [stdio client](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) starts a local process for each request. That process has your OS permissions and can operate outside the workspace. Remote HTTP and OAuth are unsupported.

## Browser tasks

See [example workflows](examples/README.md) for surveys, messaging, games, publishing and opportunity research.

## How tasks run

```mermaid
flowchart LR
  UI[Side panel] --> Pool[Task queue]
  Pool --> A[Agent A]
  Pool --> B[Agent B]
  A --> TA[Owned tabs A]
  B --> TB[Owned tabs B]
  TA --> Check{Outcome verified?}
  TB --> Check
  Check -->|Yes| Result[Result and evidence]
  Check -->|Unclear| Review[Recheck or ask user]
  Pool <--> Store[(Local checkpoints)]
```

## Engineering case study · Keeping the user's tab active

A request to research chess openings used to take over the browser every few seconds. A keyword rule treated chess research like a live game. Each observation selected the task's tab and brought its window to the front.

Version 9.0.1 keeps each agent's selected tab ID separate from Chrome's active tab. New agent tabs open in the background. Restored tasks ignore the old foreground flag. Hidden games may run more slowly because browsers throttle animation, and tab screenshots require a visible tab.

The [browser regression test](tests/e2e/focus.test.js) runs a scripted task, selects another tab, records activation events and checks that the planner continues through several turns. The test reproduced the original bug. The [agent tests](tests/extension/pool.test.js) also cover old foreground flags.

**Try it without personal accounts.** Run the browser suite below. It uses temporary profiles, local fixtures and a scripted planner. The [parallel task example](tests/e2e/parallel.test.js) runs a survey and a local chess match together and checks that the form is submitted once.

## Additional features

- Open **Today** for a local summary of archived browser results, estimated costs, blocked agents, unconfirmed WhatsApp deliveries, pending replies, Canvas deadlines and business follow-ups. Refresh to reload records. The estimate excludes desktop model calls and may exclude other provider charges.
- **Review latest 10 unread emails** uses the connected Gmail account. It groups by thread and ranks subject lines locally. It does not read message bodies or change read status.
- **Mac history** retains up to 50 jobs locally, including goals, app names, input types, times, status and short result or error text. Resume in the same or a different app after checking for partially completed actions. Forget removes a record. Screenshots and input payloads are not journaled. Goals and result text may contain private content.
- Mac capture adds on-device Vision OCR and Accessibility focus metadata. Your chosen provider receives this context with selected-display screenshots. A second request to the same vision model checks a fresh screenshot before marking the task verified. This is fallible. Each observation can incur charges.

## Run a Mac task

1. On macOS 14 or newer, open **Launch Operator.command**. The first Mac task builds a local Swift helper using Xcode Command Line Tools. Use the workspace tab the launcher opens. A separately installed extension or headless worker cannot access the helper.
2. Configure a direct vision model under **Settings**. Use **Check access** to inspect Screen Recording and Accessibility. The first run may prompt for these permissions in System Settings → Privacy & Security. Only approve the launcher or helper you recognize. Restart after changing permissions.
3. Hide private content across the selected display. Type a task in Chat, such as “In TextEdit, type a short project heading in the blank document.” Choose **Vision fallback** and switch to that app within five seconds. The selected model receives full main-display images, including other visible windows. Model fees can apply.
4. Review each proposed action in the native dialog. **Stop** is the default. **Allow once** runs one action. Use **Stop Mac** in the workspace tab to cancel a pending request. A completed input cannot be recalled. Recheck the app before approving, especially if a window or selection moved.

The Mac loop supports pointer movement, clicks, double clicks, scrolling, dragging, plain text and a limited set of keys. It checks a new image after input. The model's completion report is an assessment, not an independent guarantee. The default is 30 observations or ten minutes. Choose 15, 30, 60 or 120 observations in Screen tools. Limits above 30 allow up to 20 or 40 minutes respectively. Unapproved app changes pause the task for manual resumption in Mac history. Avoid passwords, private records, commands and financial transactions. Secure input detection depends on the app's accessibility support. Browser tasks use the separate **Run** button and can continue while a Mac task runs.

## Start in Chrome

1. Open Chrome Extensions, enable Developer mode, select **Load unpacked**, and choose **apps/extension**.
2. Open Operator’s side panel. In **Settings**, choose a provider, configure a model you have access to, and test the connection. For a custom planner service, the required endpoints are `GET /health` and `POST /api/agent/step`. The bundled workspace API handles pairing and storage. Choose a direct model provider when using the bundled API alone.
3. Enter a goal in Chat. **Run** starts work even while another job is waiting. **Answer task** sends input to the focused job. Use Command to select, pause, stop or approve an individual job.

## Gmail and local semantic memory

Gmail OAuth is optional. With it, the browser agent's `search_mail` lists up to 25 matching messages (100 at most, across pages) with sender, subject and a short preview, and `read_mail` reads one message's text when the task needs it. Long bodies are truncated, and codes near words like *code* or *PIN* are masked. Verification-code tasks only locate the message, and the text of sign-in, password-reset and security emails is never read or previewed, so a code is never passed to a model. Access is read-only.

Enable the Gmail API in your Google Cloud project, register a Chrome Extension OAuth client for this extension’s ID, and make the Google account an authorized test user when applicable. Run the following with the public client ID, reload the extension, then select **Settings → Connect Gmail**. Keep the unpacked extension at a stable path to retain its ID. Disconnect in Settings to disable the connector on this device. Google Account permissions control the upstream grant.

```sh
node scripts/configure-gmail.js YOUR_CLIENT_ID.apps.googleusercontent.com
```

For semantic retrieval, enter an installed embedding model in **Settings → Local Ollama embedding model**. Operator uses the loopback Ollama embeddings endpoint. Allow this extension’s origin in Ollama if required by your installation. Retrieval falls back to local text matching when the embedding service is unavailable. Project, Dot and watch identifiers scope agent memory.

## Paired workspace and dedicated browser

Use Node.js 24.2 or newer. From the repository root, start the service with a private admin key.

```sh
OPERATOR_ADMIN_KEY='your-private-admin-key' npm run api
```

The service defaults to loopback port 8787 and stores data in SQLite. Provision a device on the server:

```sh
curl -X POST http://127.0.0.1:8787/admin/devices \
  -H 'x-admin-key: your-private-admin-key' -H 'content-type: application/json' \
  -d '{"name":"Research browser"}'
```

Put the returned device token and service URL in **Settings → Paired workspace**. Enable **Accept read-only research jobs** on browsers that should receive jobs. To provision a second device under the same owner, include the returned userId when creating that device. A paired service receives task goals, status, results and error text. Device tokens grant access to that owner’s workspace.

Open the service URL in a desktop or mobile browser to see results and queue a research task for a selected device. A job stays queued while the device is offline. The receiving browser needs a configured model and polls roughly every 30 seconds. Use an authenticated deployment with TLS for remote access. No public hosting is provisioned by this repository.

The dedicated launcher uses a separate persistent Chromium profile. Install a Chromium build that supports unpacked extensions, or use Playwright’s Chromium. An existing Brave installation also works through OPERATOR_CHROMIUM.

```sh
npm ci
npx playwright-core install chromium
npm run desktop
```

Configure the model and pairing once in that profile. Close the interactive instance before launching the same profile unattended.

```sh
npm run worker
```

OPERATOR_PROFILE chooses its profile directory. OPERATOR_CHROMIUM selects an executable. A persistent host running this process can accept queued research jobs while the personal Chrome browser is closed. Sign-ins, extension grants and attended approvals require the interactive instance.

## Verify the build

```sh
npm ci
cargo build --release --manifest-path native/operatord/Cargo.toml
cargo test --release --manifest-path native/operatord/Cargo.toml
npm test
npm run check
npm run contract:check
npx playwright-core install chromium
npm run test:e2e
npm run bench:agents
npm run test:visual
```

The native app has its own checks. On Linux they need WebKitGTK (`libwebkit2gtk-4.1-dev` and the other packages in `.github/workflows/verify.yml`) and Xvfb:

```sh
cargo build --release --features custom-protocol --manifest-path native/app/Cargo.toml
xvfb-run -a python3 tests/native/app-smoke.py native/app/target/release/operator-app
xvfb-run -a node --test tests/integration/update-v17.test.js
```

`app-smoke.py` starts the app with a disposable home folder and checks that its host starts Operator's core. It then measures the CPU time start-up took, the CPU and memory of each Operator process at idle, that quitting stops the app and its host but leaves the core running, and how long a restart takes. `--report file.json` saves the figures, and CI keeps them for Linux and macOS. `update-v17.test.js` runs the whole v16-to-v17 update. An installed v16 downloads a v17 bundle from a signed feed and installs it. The installer starts the real app, and v17's own host passes the update's health checks. Then the owner goes back to v16. On a Mac, pass the built app's `Contents/MacOS/Operator` to `app-smoke.py` instead. `npm run test:visual` opens every section and the command window in Chromium at three window sizes and in the light theme, and fails on any page error.

The browser tests require ffmpeg and ffprobe on PATH. They create temporary signed-out profiles, use a scripted planner, and exercise the real extension UI, content scripts and media renderer. The Studio, WhatsApp and survey pages in the suite are controlled fixtures. No account credentials are needed. To use Brave on macOS, set OPERATOR_CHROMIUM to its executable in the application bundle.

`npm run bench:agents` runs the daemon, agents, journal and verifier on workloads with known answers. It reports false completions, duplicate side effects, recovery time after a worker crash, latency and cost, and fails if any completion was false or any send was repeated. The models in it are scripted, so it measures Operator's machinery, not model quality. `--real` adds a small real-model run when a provider key is set. Run `npm run benchmark` for the scripted suites. On a Mac with Swift, run `npm run eval:desktop` for file renaming, PDF extraction, recovery and a system check against temporary files. These exercises use fixed plans and scripted approvals. They measure execution, not autonomous planning accuracy.

## Deployment limits

**v17 limits.** Voice is push-to-talk. A recording is transcribed after you let go, using your OpenAI key, and replies are read with the system voice. There is no wake word and no streaming transcription. Operator does not add items to Spotlight's index, a Share extension or Shortcuts actions, and it reads Calendar through the existing Mail and Calendar tools rather than EventKit. Chromium is not bundled: the optional separate browser uses Brave or the browser named in `OPERATOR_CHROMIUM`. Claude Code and Codex are tested against stand-ins of their command-line tools, not against live accounts.

**v17.1 limits.** Chrome does not let an app install an extension outside the Chrome Web Store, so connecting takes one **Load unpacked** with Developer mode on; after that the copy updates with the app. Chrome must be running for browser tasks (they wait otherwise, unless you choose the separate browser). Agents read background tabs as text and elements, but Chrome only takes screenshots of the tab on screen, so a page whose content is only in images or a canvas is read less well in the background. Agents do not sign in for you: a page that asks you to sign in, or a security check, stops the task and asks you. One Chrome profile is connected at a time: the one that connected last is used and the other stands by. The automated tests use Chromium and local test sites with a signed-in session, not your Canvas or WhatsApp accounts, and they run with a scripted model, not a live one.

The extension controls browser tabs. The optional Mac launcher supports reviewed input in one foreground app at a time. Publishing, mail access, external AI sites and public multiplayer depend on the user’s actual sessions and service behavior. The API uses the SQLite driver. The supplied PostgreSQL schema, broad connector roadmap, production load and disaster-recovery targets need further implementation or validation. The extension requests broad website access. Chrome’s site access controls determine which pages it can use. Model settings and device credentials are held by the local browser profile.

**macOS launcher.** Double-click **Launch Operator.command** in the project folder to open the dedicated profile. The launcher installs the locked browser library on first run and uses Brave if installed. Configure your provider in the opened panel.

**Container and backups.** With Docker running and OPERATOR_ADMIN_KEY set, run `docker compose -f infrastructure/deployment/compose.yaml up -d --build`. The workspace API listens on the host’s loopback interface and uses a named data volume. For a local SQLite deployment, `node scripts/backup-workspace.js operator.db backup.db` creates a verified snapshot at a new path. To check a restore, start a separate API process on a different port with OPERATOR_DB pointing at a copy of the snapshot.
