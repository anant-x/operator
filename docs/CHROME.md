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
