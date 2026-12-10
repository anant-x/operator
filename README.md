# Operator · 10.0.0

A browser assistant that runs several tasks while you keep using your browser. Each task tracks its own tabs, decisions and progress. A separate macOS helper supports reviewed desktop input.

[Chrome extension](https://github.com/anant-x/operator/releases/download/v10.0.0/Operator-v10-extension.zip) · [Full Mac project](https://github.com/anant-x/operator/releases/download/v10.0.0/Operator-v10.zip) · [Run the tests](#verify-the-build)

**Install** — Unzip the extension, open Chrome Extensions, enable Developer mode and choose **Load unpacked**. Select the folder containing `manifest.json`. In the full project that folder is `apps/extension`.

## Choose a workspace

| Mode | Where it works | What to expect |
| --- | --- | --- |
| Background, the Chat default | New inactive browser tab | Include the site in the goal. Operator pauses on discovering you selected its working tab. Switch away and resume. Browser profiles still share site logins across their tabs. |
| Current tab | Selected page | Use this for an open form, WhatsApp Web conversation or page-specific watch. The task may change this page. |
| Screen tools | Mac launcher only | Run a local capture test, preview one selected window or watch for text without bringing it forward. A watch samples OCR roughly every ten seconds for up to ten minutes while the dialog stays open. Closing the dialog stops the watch. |
| Run on Mac | Foreground app on the selected display | Sends screen images and recognized text to your configured vision provider. Each input and approved app switch needs a native review. Use this when you can give Operator the desktop. |

**Pause all** blocks new jobs and pauses running browser work in this profile. The extension shortcut is Command+Shift+9 on Mac or Ctrl+Shift+9 on other platforms, subject to browser shortcut availability. The menu app also registers Option+Shift+Command+9 when available. Unlocking lets scheduled and queued work continue. Manually resume paused tasks. Input already sent cannot be recalled. A website can still open pop-ups, timers may slow in hidden tabs and a browser approval may need attention.

## Install the Mac launcher

[Download Operator.app for Apple silicon](https://github.com/anant-x/operator/releases/download/v10.0.0/Operator-v10-mac-arm64.zip). This is a locally signed development build for macOS 14 or newer. It has no Apple notarization. Install Node.js 24.2+ in a standard Homebrew location and Brave in Applications, or install the matching Playwright Chromium. The menu item opens the workspace, pauses work and quits the dedicated browser. The source launcher and packaged app share the default profile, so use one at a time. If Gatekeeper blocks the download, build locally from reviewed source with `npm ci` and `npm run build:mac`.

**Check access** reports permissions for the running helper. macOS treats different builds or launchers separately. Use **Screen tools → Test capture** to capture only a generated test window and verify OCR without an AI account. Use **List windows & displays** to choose a monitor or review allowed app destinations for the next task. Screen Recording and Accessibility are controlled by macOS. Only grant them to a build you trust.

## What's new in v10

- **Today** shows live tasks, seven rolling days of browser outcomes, median completed duration, and archived action types and verification status. The charts use available local history. An empty history has no measured median.
- **Command → Team workflow** runs parallel research branches, a dependent draft, and a review. Choose opportunities, original video planning, study schedules or reply drafts. These four templates use read-only browser policy. The owner reviews and sends any drafts separately.
- **Remember** saves an explicit preference from Chat. Use Memory to manage it. Relevant personal context can be included with model requests.
- **Recovery** pauses after uncertain external actions. Check the target before resuming. Never infer delivery from a draft or a missing response.
- **Reproduce the tests** with `npm run benchmark` after setup. It saves counts and elapsed times for each suite in `artifacts/verification.json`. These are scripted checks, not a measurement of performance on arbitrary real-world requests.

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
- **Opportunities** stores client names, stages and follow-up dates locally. Paid and closed records leave the follow-up list. Draft buttons populate Chat for review. They do not submit applications, publish or contact people.
- Try “Play chess against a hard bot” or choose easy or medium. Krillion filters repeated answers in the current category, including case and whitespace variants. Live party reliability still depends on the lobby, network and model latency.
- After attaching a clip for upload, the completion check expects English Studio confirmation text, a visible video URL and any explicitly requested visibility. Missing evidence can pause a successful upload. Check the existing Studio record before retrying.
- **Mac history** retains up to 50 jobs locally, including goals, app names, input types, times, status and short result or error text. Resume in the same or a different app after checking for partially completed actions. Forget removes a record. Screenshots and input payloads are not journaled. Goals and result text may contain private content.
- Mac capture adds on-device Vision OCR and Accessibility focus metadata. Your chosen provider receives this context with selected-display screenshots. A second request to the same vision model checks a fresh screenshot before marking the task verified. This is fallible. Each observation can incur charges.

## Run a Mac task

1. On macOS 14 or newer, open **Launch Operator.command**. The first Mac task builds a local Swift helper using Xcode Command Line Tools. Use the workspace tab the launcher opens. A separately installed extension or headless worker cannot access the helper.
2. Configure a direct vision model under **Settings**. Use **Check access** to inspect Screen Recording and Accessibility. The first run may prompt for these permissions in System Settings → Privacy & Security. Only approve the launcher or helper you recognize. Restart after changing permissions.
3. Hide private content across the selected display. Type a task in Chat, such as “In TextEdit, type a short project heading in the blank document.” Choose **Run on Mac** and switch to that app within five seconds. The selected model receives full main-display images, including other visible windows. Model fees can apply.
4. Review each proposed action in the native dialog. **Stop** is the default. **Allow once** runs one action. Use **Stop Mac** in the workspace tab to cancel a pending request. A completed input cannot be recalled. Recheck the app before approving, especially if a window or selection moved.

The Mac loop supports pointer movement, clicks, double clicks, scrolling, dragging, plain text and a limited set of keys. It checks a new image after input. The model's completion report is an assessment, not an independent guarantee. The default is 30 observations or ten minutes. Choose 15, 30, 60 or 120 observations in Screen tools. Limits above 30 allow up to 20 or 40 minutes respectively. Unapproved app changes pause the task for manual resumption in Mac history. Avoid passwords, private records, commands and financial transactions. Secure input detection depends on the app's accessibility support. Browser tasks use the separate **Run** button and can continue while a Mac task runs.

## Start in Chrome

1. Open Chrome Extensions, enable Developer mode, select **Load unpacked**, and choose **apps/extension**.
2. Open Operator’s side panel. In **Settings**, choose a provider, configure a model you have access to, and test the connection. For a custom planner service, the required endpoints are `GET /health` and `POST /api/agent/step`. The bundled workspace API handles pairing and storage. Choose a direct model provider when using the bundled API alone.
3. Enter a goal in Chat. **Run** starts work even while another job is waiting. **Answer task** sends input to the focused job. Use Command to select, pause, stop or approve an individual job.

## Workflows

| Request | What to expect |
| --- | --- |
| “Check my email and play chess” | Two independent tasks. A plain chess request starts an on-device bot match with a visible board, legal move history, saved position and a result. Naming Chess.com or Lichess uses the external site. |
| “Play Krillion” or “Join Puffer Party” | Operator opens the official game. For a private match, include the room code and display name. Gameplay uses the visible category, enabled answer field and actual game feedback. Timed rounds depend on model and network latency. |
| “Keep replying to Ada on WhatsApp on my behalf” | Select **Current tab** and open Ada’s conversation in WhatsApp Web. The watch starts with the existing history and handles new incoming messages. It checks the exact contact and incoming message key again at send time. New messages queue while it is replying or cooling down. The phone and native WhatsApp apps are outside the extension. |
| “Ask Grok for ideas, send the result to Ada on WhatsApp, then email Ada’s reply to [recipient]” | One dependent task across tabs. The agent can checkpoint after its outgoing message and wait for Ada’s reply in that open thread. The original task resumes when the reply arrives. Give the exact contact name and email recipient. External send actions can request approval. |
| “Fill this survey using my profile” | Select **Current tab** and open the survey first. Operator can fill supported browser controls, ask about unknown answers and verify the submitted result. A script-driven or embedded form may need input from you. |
| “Trim 5–20 seconds and upload the clip privately to YouTube” | Click **Attach video** in Chat, select footage, and enter the goal. The renderer creates a WebM with audio when the source has an audio track. **Save clip** downloads the rendered file. On an upload request, Operator attaches the rendered clip to the signed-in YouTube Studio upload dialog, then proceeds through Studio. Each clip can be up to 120 seconds. Render time is roughly playback time. |
| “Check my inbox” or “Find the verification email from [service]” | Use an existing signed-in inbox or connect Gmail below. The connector can search subjects and senders. A verification-mail lookup finds messages from the last ten minutes using sender metadata. The account owner handles the login challenge. |
| Recurring inbox or opportunity research | Create a Dot with a specific goal and schedule. It runs while its browser runtime is available. The Command tab also suggests research from synced Canvas deadlines and failed project steps. Income research produces leads and drafts. Earnings require an actual opportunity and successful work. |

**Screen sharing.** Vision mode captures the active task tab when Chrome permits it. For another window or display, start a task, click **Share screen**, choose that task and select a screen in Chrome’s picker. The selected model can receive frames until sharing stops. This grants visual context. Mouse and keyboard actions target browser tabs.

**Completion.** A browser task that proposes completion goes through a separate verification call. The runner keeps negative verdicts unfinished and exposes missing evidence. Browser evidence and model judgments can still be wrong. Local chess uses the board rules directly. Verify published media in Studio using the resulting video link and visibility.

## Gmail and local semantic memory

Gmail OAuth is optional. Enable the Gmail API in your Google Cloud project, register a Chrome Extension OAuth client for this extension’s ID, and make the Google account an authorized test user when applicable. Run the following with the public client ID, reload the extension, then select **Settings → Connect Gmail**. Keep the unpacked extension at a stable path to retain its ID. Disconnect in Settings to disable the connector on this device. Google Account permissions control the upstream grant.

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
npm test
npm run check
npx playwright-core install chromium
npm run test:e2e
```

The browser tests require ffmpeg and ffprobe on PATH. They create temporary signed-out profiles, use a scripted planner, and exercise the real extension UI, content scripts and media renderer. The Studio, WhatsApp and survey pages in the suite are controlled fixtures. No account credentials are needed. To use Brave on macOS, set OPERATOR_CHROMIUM to its executable in the application bundle.

## Deployment limits

The extension controls browser tabs. The optional Mac launcher supports reviewed input in one foreground app at a time. Publishing, mail access, external AI sites and public multiplayer depend on the user’s actual sessions and service behavior. The API uses the SQLite driver. The supplied PostgreSQL schema, broad connector roadmap, production load and disaster-recovery targets need further implementation or validation. The extension requests broad website access. Chrome’s site access controls determine which pages it can use. Model settings and device credentials are held by the local browser profile.

**macOS launcher.** Double-click **Launch Operator.command** in the project folder to open the dedicated profile. The launcher installs the locked browser library on first run and uses Brave if installed. Configure your provider in the opened panel.

**Container and backups.** With Docker running and OPERATOR_ADMIN_KEY set, run `docker compose -f infrastructure/deployment/compose.yaml up -d --build`. The workspace API listens on the host’s loopback interface and uses a named data volume. For a local SQLite deployment, `node scripts/backup-workspace.js operator.db backup.db` creates a verified snapshot at a new path. To check a restore, start a separate API process on a different port with OPERATOR_DB pointing at a copy of the snapshot.
