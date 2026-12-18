# Chrome

Almost everything Operator does on the web happens in your everyday Google Chrome, in the tabs and
sign-ins you already have. The connection is Operator's extension talking to the app through
Chrome's *native messaging*: Chrome starts a small host program that Operator installs, and that
host relays between the extension and Operator's background service.

## Connecting Chrome once

**Connections → Chrome → Connect Chrome** does four things:

1. Puts a copy of the extension in `~/Library/Application Support/Operator/Chrome Extension`. The
   extension has a fixed identity (`kmecbignfhgdnjlcojlhbbjmhnnbaelj`), so Chrome and Operator
   always recognise it. The app refreshes this copy on every launch, and the extension reloads
   itself when the copy on disk is newer: the extension updates with the app.
2. Writes the launcher Chrome starts (`~/.operator/chrome/operator-chrome-host`).
3. Writes Chrome's native-messaging manifest, which allows only Operator's extension to start it.
4. Opens a ten-minute pairing window for the extension that connects next.

Chrome does not allow an extension from outside its store to be installed silently, so the one
manual step is yours: in `chrome://extensions`, turn on **Developer mode**, choose **Load
unpacked** and select the folder above. Operator shows these steps and opens the folder for you.
After that you never repeat this: Chrome remembers the extension, and Operator reconnects by
itself whenever Chrome opens.

Agents use only the sites you allow (Connections → Chrome → *Site to allow*). Everything else is
off limits to them, whatever tabs are open.

## What the connection states mean

| State | Meaning | What happens |
|---|---|---|
| Connected | The extension is running and answering | — |
| Not connected | Chrome has never been connected | Use **Connect Chrome** |
| Waiting for the extension | Pairing is open; the extension has not connected yet | Load the extension (steps shown) |
| Not running | Chrome is closed, or the extension is turned off | Reconnects by itself when Chrome opens |
| Not answering | The extension connected but stopped answering its heartbeats | **Repair Chrome Connection** |
| Extension out of date | Chrome runs an older extension than the app has | Repaired automatically (the copy on disk is refreshed and the extension reloads) |
| Needs repair | The manifest or launcher is missing or points at the wrong place, or the host cannot reach Operator | Repaired automatically; if that does not help, **Repair Chrome Connection** |

## Repair Chrome Connection

The Health Center repairs Chrome in two steps. The first runs on its own: it rewrites the
manifest and launcher for the installed Operator. It never opens a window and never lets a new
browser pair. The second, **Repair Chrome Connection**, is yours to press: it does the same and
also reopens pairing for ten minutes, so the extension can pair again if its pairing was lost.

## Why the connection survives updates and moves

Before v18 the launcher pointed at the Node runtime inside whichever app copy wrote it. When that
copy was moved, replaced, updated, or was a temporary copy macOS made (App Translocation), Chrome
started a host that no longer existed and reported a native-host timeout even though pairing had
worked. The v18 launcher finds the installed Operator each time Chrome starts it (the installation
record, then `/Applications/Operator.app`, then `~/Applications/Operator.app`) and never uses a
translocated or disk-image copy. When it finds nothing it can run, it tells the extension why, in
Chrome's own message format, instead of exiting silently.

The bridge also carries a protocol version and heartbeats (version 2): the extension and host
agree on what they both understand, and a connection that stops answering is noticed at the next
heartbeat instead of when the next task fails.

## When Chrome restarts or disconnects mid-task

A browser action that was sent but whose result never came back (Chrome quit, the Mac slept) is
recorded as *uncertain*, not failed. The task stops at reconciliation instead of repeating it, so
a message is not sent twice; Operator checks what actually happened, or asks you. Actions whose
result was confirmed are not repeated when the task continues. `tests/e2e/chrome-restart.test.js`
restarts a real Chromium mid-task and checks this.

## One engine for the app and the side panel (18.1)

From 18.1, a browser task from the app (the command center, an automation, a task another agent
creates) runs on the extension's own engine, the agents the side panel runs. The app's browser
worker (`apps/core/sharedBrowser.js`) starts the task in Chrome with `agent.start` and follows it
with `agent.get`. It shows the engine's progress in the app: phase, step, the tab it controls, the
model that answered, and a provider retry with its countdown. It cancels the run in Chrome when the
task is cancelled in the app. The extension reports the `agent` capability in its status; an
extension from before 18.1 does not, and the app's own Chrome agent (`apps/core/chromeAgent.js`)
runs the task as in 17.1.

What a task from the app keeps, whichever engine runs it:

- **Allowed sites only.** The engine checks the page with the bridge before it reads it and before
  it navigates. On a site you have not allowed for the app it stops and asks you to allow it, in the
  app (the task shows **Needs a site** with an **Allow** button) or in the side panel. It carries on
  once you do. The tab's address and title are not sent to the app for a site it may not use.
- **The app's approval rules.** Whether an action is consequential is decided from the page by the
  same rules the app's agents use (`packages/routing/consequence.js`, copied into the extension). A
  consequential action waits for the app: the daemon's policy decides (a standing rule, or you in
  the app), the decision and the action are journaled once, and only then is Chrome told to act. The
  approval names that exact request; one asked again after the page changed has a new id, so an
  earlier decision never approves it. You can decline from the side panel; you cannot approve there.
  The extension's own policy still applies on top.
- **The app's models.** The engine plans through the app's `models` endpoint, which only the native
  host may call (see [AI providers](PROVIDERS.md)).
- **One history.** The run is kept in the extension's task history with the app's task id, and a
  retry in the app continues the same conversation in Chrome.

If Chrome disconnects during a task, the app waits for it to come back, freeing the task's slot, and
then follows the same run; it does not start it twice.

## Limits

- **Developer mode.** Chrome may show a banner about extensions in Developer mode, and if
  Developer mode is turned off Chrome disables the extension. Operator then shows *Not running*
  and the steps to turn it back on; it cannot turn Developer mode on for you. Publishing the
  extension in the Chrome Web Store would remove this step; it is not published.
- Only Google Chrome, Chrome Beta, Chrome Canary and Chromium are supported.
- Agents use one Chrome at a time: if two Chrome profiles have the extension, the one that
  connected most recently is used.
- The extension sends a heartbeat every 25 seconds; a connection that misses its answer is shown
  as *Not answering*.
