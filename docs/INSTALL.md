# Installing Operator

Operator is a Mac app for Apple silicon (macOS 14 or newer). The app carries its own Node runtime,
its background service (`operatord`) and its agents; nothing else needs to be installed.

## The short version

1. Download `Operator-v18-mac-arm64.zip` from the [latest release](https://github.com/anant-x/operator/releases/latest)
   and unzip it.
2. Drag **Operator.app** into **Applications**. Operator treats the copy in `/Applications`
   (or, if there is none, `~/Applications`) as *the* installation: it is the copy that owns the
   background service, updates itself, answers Chrome and opens at login.
3. Open it. The app is signed with Operator's own release certificate but is not notarized by
   Apple, so the first launch is blocked: open **System Settings → Privacy & Security** and choose
   **Open Anyway** (on macOS 14, right-click the app → **Open** also works). Operator does not
   remove the quarantine flag or work around Gatekeeper for you; if macOS blocks it, the app's
   Health Center offers **Show in Finder** so you can do this step.
4. Follow the checklist on the Home screen: **Connect Chrome** once ([Chrome](CHROME.md)) and
   add one AI provider key once ([Providers](PROVIDERS.md)). From then on you use it normally.

## What Operator does about extra copies

Before v18, a second copy (for example a new download left in `Downloads` next to an older copy
in Applications) could take over the background service, rewrite where Chrome and the agents
start from, and update itself instead of the installed copy. v18 recognises each situation:

| You open… | What happens |
|---|---|
| The copy in Applications | It records itself in `~/.operator/install/current.json` and owns the background service. |
| A copy in Downloads with the same or an older version | It uses the running service without taking it over, does not update itself, and tells you to use the installed copy (Health Center → **Switch to the installed Operator**). |
| A copy in Downloads that is newer | It may run the service, and offers **Install this copy in Applications**. The older copy is archived, not deleted. |
| A copy macOS is running from a temporary location (App Translocation, after opening it straight from Downloads) | It finds the original and says which case it is (below). It never points Chrome or Open at login at the temporary path. |
| A disk image | It runs, but cannot update itself until it is copied to Applications. |

Operator never deletes an application. An extra copy is **archived**: renamed out of the way to
`~/.operator/install/archive/<time>-<version>-<build>/Operator.app.archived` with a small manifest
next to it, and unregistered from LaunchServices so macOS and Chrome cannot start it by mistake.
Archiving needs your confirmation, and a copy that is running must be quit first. To restore one,
rename it back to `Operator.app` and move it where you want it.

### App Translocation

macOS runs an app you downloaded from a temporary, read-only copy until you move it in Finder.
Operator cannot update itself there. It reads the original's location from macOS's mount table and
tells you which case you are in:

| Health says | What it means | What to do |
|---|---|---|
| *macOS is running Operator from a temporary copy* | You opened it from Downloads (or another folder) without moving it | Quit Operator from the menu bar, drag it to Applications in Finder, open it from Applications |
| *Operator is in Applications now, but the copy running is the temporary one* | You moved it, but the temporary copy kept running in the menu bar. Opening the moved copy only brings the running one forward, since one Operator runs at a time | **Switch to the installed Operator**: this copy quits completely, then the installed one opens |
| *macOS still treats Operator in Applications as just downloaded* | It was put in Applications by something other than Finder (Terminal, a script), so macOS still translocates it | Quit Operator, then in Finder drag Operator from Applications to the Desktop and back, and open it from Applications |

When you open Operator from another place while a copy is running, Operator now notices the launch,
says which copy is still running, and offers the switch. Before 18.0.1, **Open the installed
Operator** quit only the app's background part, so the temporary copy kept running.

Operator never removes the quarantine attribute, never turns off Gatekeeper or any other macOS
check, and never runs anything with administrator rights to work around them. Moving the app in
Finder is how macOS records that you chose to keep it.

**Open at login** is a LaunchAgent (`~/Library/LaunchAgents/Operator.plist`). If it points at a copy
that moved or a temporary path, the Health Center repairs it to point at the installed copy.

## Upgrading from an earlier version

Installed copies of v14.1 and later update themselves through the signed update feed; see
[Updates](UPDATES.md) and [Migration](MIGRATION.md). If you have more than one copy, open the one
in Applications after the update. The Health Center lists any other copies it finds and offers to
archive them.

## Running from source

```bash
npm ci
```

```bash
npm run build:mac
```

The build needs Rust and Xcode's command-line tools; `scripts/build-mac.sh` prints the path of the
built app. A copy run from source (`npm run desktop`) and the app share the default profile in
`~/.operator`, so use one at a time.

## Where your data lives

Everything that matters is outside the app bundle, so replacing or archiving an app copy never
touches it:

| What | Where |
|---|---|
| API keys | The macOS keychain (service `operator`); never in files Operator writes |
| Tasks, memory, journal, events | `~/.operator/daemon/operator.db` (SQLite, with backups before every update in `~/.operator/updates/backups`) |
| Shared settings (providers, routing, limits) | Held by the background service; `~/.operator/providers.json` is migrated into it once |
| Installation record and archived copies | `~/.operator/install/` |
| Recovery journal | `~/.operator/health/recoveries.jsonl` |
| Diagnostic reports you export | `~/.operator/diagnostics/` |
| Chrome connection files | `~/.operator/chrome/` (pairing and the launcher Chrome starts), Chrome's `NativeMessagingHosts` folder, and the extension folder `~/Library/Application Support/Operator/Chrome Extension` |
