# Migration, version by version

Installed copies update themselves; this page says what each step changes and what, if anything,
you do. Your data (keychain entries, `~/.operator` with its databases, memories, settings, browser
profiles and pending tasks) stays where it is through every update.

## To v18 (from 17.1, 17.0 or 16)

**What you do:** nothing, unless you have more than one copy of Operator. After the update, open
the copy in Applications; Health lists any other copies and offers to archive them.

**What changes:**

- The background service now belongs to the installed copy. A copy in Downloads (or any copy older
  than the running service) uses it without taking it over, and does not update itself. The first
  v18 start replaces a running 16, 17.0 or 17.1 service, keeping its tasks, memories and
  objectives; a hung or crashed one is taken over within a bounded time.
- Chrome's launcher is rewritten to find the installed app each time; after the update the
  extension reloads itself from the refreshed copy. You do not reconnect Chrome.
- Model settings move from `~/.operator/providers.json` into the shared configuration held by the
  background service, once. Routing modes keep their meaning (v17 *quality*, *balanced*, *fast*,
  *cheap* become Maximum intelligence, Balanced, Fastest, Lowest cost); custom routes are kept.
  Keys stay in the keychain entries 17.1 wrote.
- Models come from what each provider lists for your key. If a model you used was retired, the
  replacement rules in [Providers](PROVIDERS.md) apply.
- The extension uses the app's configuration when connected, instead of its own model settings.
- New: the Health Center, Repair All, diagnostic export, safe mode, and the onboarding checklist.

**Database:** unchanged from 17.1 (no migration). **Going back:** Go Back to Previous Version
returns to the build you updated from, with your data, including tasks and memories written under
v18 (tested from 17.1 in `tests/integration/update-17_1.test.js`).

## To 17.1 (from 17.0)

Browser tasks moved into your own Chrome through Connect Chrome and a native-messaging bridge.
The update turned the separate background browser off once; its profiles stayed on disk.

## To 17.0 (from 16)

The app became a native Tauri app with its own window, menu bar item and command window, on the
same Rust core. Bundle id, code-signing identity and update key were unchanged, so macOS kept its
permissions. No database changes.

## To 16 (from 15)

Problems move through detected, prepared, executed, verified and resolved, and the core refuses to
call one resolved without a passing check against the world. Typed application actions (GitHub,
Google Calendar, Gmail) with credentials held by the harness. Database migrations ran
automatically, rehearsed on a copy first.

## To 15 (from 14)

Personal intelligence: world model, objectives, problems and skills in the core database.

## To 14.1 and 14

14 introduced the persistent Rust core (operatord) with its task queue and journal. 14.1 added
automatic signed updates. Copies from 14.0 and earlier need one manual install of a newer
download; every later copy updates itself.

## Going back further

Each update keeps one previous version for going back. When the older version cannot read the
database because the newer one migrated it, the installer puts back the backup taken just before
that update, so the older version never faces a format it does not know; anything recorded after
that update is then not kept. When the format did not change (v18 and 17.1 share it), nothing is
restored and nothing is lost.
