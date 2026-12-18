# Known limitations

What v18 does not do, or does only partly. Each item says what happens instead.

## Not tested automatically

- **Your accounts.** No automated test signs in to Canvas, WhatsApp Web, Gmail, Google Calendar
  or Krillion, or uses your Anthropic, OpenAI or Gemini keys. The provider tests use local servers that answer
  like those APIs (status codes and bodies the providers document), and the Chrome tests use a local
  site in a test Chromium, not your Chrome profile. Whether a particular site's pages or a
  particular account's limits behave as the stand-ins do is checked only when you use them.
- **Your Mac.** Resource figures come from GitHub's runners and a Linux container, compared against
  17.1 on the same machine in the same run. They are not measurements of an M4 MacBook Air. macOS
  memory-pressure and battery readings are exercised through their parsers, not on real hardware
  under load.
- **macOS behaviour CI cannot reproduce.** LaunchServices error -600 with several registered copies
  is mitigated (archived copies are unregistered and the installed one re-registered) and the
  diagnostic report lists every copy of Operator found, but it does not include LaunchServices' own
  registration list, and the error itself cannot be produced in CI.
  App Translocation is detected from the path macOS gives the app, tested with simulated paths.

## Things Operator cannot do for you, by design

- **First launch.** The app is signed but not notarized: macOS blocks the first launch until you
  choose Open Anyway. Operator does not remove the quarantine flag or bypass Gatekeeper.
- **Chrome's Developer mode.** The extension is loaded unpacked, so Chrome needs Developer mode,
  and turns the extension off if Developer mode is turned off. Operator detects this and shows the
  steps; it does not change Chrome's settings. Publishing the extension in the Chrome Web Store
  would remove this; it is not published.
- **Keys and accounts.** A refused, expired or out-of-credit key can only be fixed by you. Other
  providers carry on meanwhile.
- **Processes it cannot identify.** If something other than a verified operatord holds Operator's
  lock, Operator tells you what it found and does not stop it.
- **Uncertain actions.** When an action (a send, a submission) was started but its result never
  came back, Operator does not repeat it on its own. Where the application can be checked, Operator
  checks it; otherwise you confirm whether it happened.

## Partial

- **A power cut during the swap.** The installer replaces the app with two renames. If the Mac
  loses power in the instant between them, `Operator.app` is missing from Applications; both
  versions are next to it as hidden folders (`.Operator.app.old.<number>` is the previous version,
  `.Operator.app.new.<number>` the new one), and renaming either back to `Operator.app` restores
  Operator. Operator cannot do this itself because none of it is running then. An atomic swap needs
  a system call a shell script cannot make. No test covers it.
- **A stuck agent host after a core crash.** When the core is killed outright, its agent host
  notices within two seconds and exits, handing its tasks back. An agent host whose event loop is
  itself blocked cannot notice; its leases expire and its tasks go back to the queue, but the
  process stays until it is stopped. The restarted core does not stop leftover processes it did not
  start.
- **Log size.** Agent logs are rotated at 10 MB when an agent starts; one that runs for weeks
  without restarting can grow beyond that until its next start.
- **Retries are bounded.** A task interrupted by a temporary problem retries up to 12 times,
  waiting longer each time (about two hours in all), and then stops with the reason and what to do.
- **One Chrome at a time.** If several Chrome profiles have the extension, agents use the one that
  connected most recently.
- **Battery awareness** is a mode (Battery, or Auto when unplugged) that runs fewer agents and
  samples less often. There is no per-task energy budget.
- **Browser tasks on the extension's engine (18.1).** The daemon's journal records each
  consequential step of such a task (a send, a submission, a payment, a download) with its approval;
  read-only steps (opening a page, scrolling, reading) are recorded in the extension's own task
  history, which the app shows for the task, not as separate journal entries. An extension from
  before 18.1 does not offer its engine, and browser tasks from the app then run on the app's own
  Chrome agent as in 17.1 and 18.0.
- **Routing.** Commands are routed by weighing the words of the command, the Chrome tabs you have
  open, the app in front and routes you corrected before. The router does not ask a model, so it
  works offline and costs nothing; a command it is unsure about says so and lists the other likely
  routes, and the route can be changed in the command window before it runs.

## The accelerated evaluation

`scripts/evaluate-v18.mjs` compresses a week into minutes by dividing Operator's waits by ten. Its
recovery times are in accelerated seconds, its prices are simulated, and its providers and outbox
are local stand-ins. It shows that the recovery paths work together under repeated faults; it is
not a record of real use.
