# Updates

Operator updates itself through a signed update feed (the
[`updates` branch](https://github.com/anant-x/operator/tree/updates)). An update is a transaction:
it either completes with the new version proven healthy, or the previous version is put back with
your data as it was.

## When it updates

The installed app checks the feed 20 seconds after it starts and then every 15 minutes, downloads
the newest build for your channel in the background (an interrupted download resumes), and
installs it when Operator is idle: no agent task running, no Autopilot run open and no keyboard or
mouse input for ten minutes. After three days it installs even with agent tasks running (they are
handed back and continue afterwards); an open Autopilot run still waits. **Install Update Now**
(menu, or Settings → Updates) installs at once.

- **Stable** gets a release when the version is raised, or weekly when anything changed.
- **Nightly** gets every change merged to `main`.

Both only ever see builds that passed the full test suite on Linux and macOS and, from v18, the
acceptance gate ([testing](TESTING.md)). The release workflow publishes nothing else.

## Only the installed copy updates

A copy that is not the installed one (one in Downloads next to the copy in Applications, a second
copy) does not update itself; it says that the installed one does, and the Health Center offers
**Switch to the installed Operator**. A copy macOS runs from a temporary location, or one on a disk
image, cannot update until it is moved to Applications (see
[App Translocation](INSTALL.md#app-translocation)).

Two copies of Operator share one `~/.operator`, so only one of them works on an update at a time
(a lock in `~/.operator/updates/lock`, released when that copy finishes or exits). The other shows
*waiting* and says which copy is working. While an installer is swapping the app, no copy unpacks
anything over the copy it is installing.

## The update transaction

1. **Verify.** The feed is signed (Ed25519) and numbered, so an old feed cannot be replayed. Each
   archive is signed and bound to its build number and checksum. On macOS the app inside must
   carry the same code-signing identity as the installed one (`codesign`), which is also what keeps
   Screen Recording and Accessibility granted across updates. A build for another processor is
   refused before anything is stopped.
2. **Check space.** Room for the download, the staged copy, a backup of your data and a copy of the
   current version for going back. If there is not enough, nothing is downloaded or stopped, and
   the update waits with the reason shown.
3. **Rehearse.** The new version's database migrations run on a copy of your data. An update whose
   migration would fail is never installed.
4. **Hand back work.** Running agent tasks go back to the queue with their checkpoints; an open
   Autopilot run is saved as interrupted. The background service stops cleanly and the database is
   backed up (`~/.operator/updates/backups`).
5. **Swap.** An installer outside the app replaces the bundle and starts the new version.
6. **Prove.** The new version must report, within three minutes: the right build is running, its
   background service is up with migrations applied, the agents are back, every pending task is
   still there, and the Chrome extension kept its identity.
7. **Commit or go back.** If every check passes, the update is committed. If a check fails because
   of this version, the installer puts the previous version back, restores the database backup if
   the new version had already changed its format, and never offers that build again.

Each step is written to a transaction record (`~/.operator/updates/txn`) before it is taken, so
an update interrupted by a power cut or restart is finished or undone on the next launch.

## When an update cannot be installed (18.0.1)

Every failure is either **temporary** or **permanent**, and Operator says which.

- **Temporary**: unpacking failed (`ditto` or `unzip` exited with an error, was stopped or timed
  out), the disk filled up, a check could not run (its tool or the new core did not start). The
  release itself may be fine. Unpacking is tried twice more within seconds, in a fresh folder each
  time; after that the next try waits 5 minutes, then 30, 2 hours and 8 hours. After five failed
  tries Operator stops and shows the update as **blocked, can be retried**. **Retry Update**
  (Settings → Updates, or Health) tries again immediately. A temporary failure never blocks a
  release for good.
- **Permanent**: the release is not what its signed feed promised (another app, another build,
  another processor), its code signature is invalid or made by another identity, or its
  migrations fail on a copy of your data. A failed bundle check is confirmed on a fresh unpack
  before the release is blocked, so a damaged unpack cannot block a good release. Retry Update
  does not unblock it.

Operator never says *up to date* while a newer release is blocked. It says *Operator X could not
be installed*, the stage (download, unpack, verify, rehearsal, install), the reason, and whether
it can be retried.

Storage is checked from the release's own sizes before downloading (room for the archive and its
unpacked copy), again before unpacking (the archive's exact unpacked size), and before installing
(the new version, a backup of your data, a copy of this version). Not enough room makes the update
*wait* with the amount needed and free; it is not counted as a failed try.

Every failed unpack is recorded whole in `~/.operator/updates/history.json` (event
`attempt_failed`): the command, its exit code or signal, whether it timed out, the last 16 KB of
what it printed, how long it ran, the archive's size and number of files, its unpacked size, and
the free space where it unpacked. Operator 17.1 and 18.0.0 kept only the first line of the error.

**Repair Updater** (Health → Updates, and Settings → Updates) releases a lock left by a copy that
has exited, removes half-finished unpacks and downloads that cannot resume, resets the retry
count, unblocks releases that were blocked by a temporary failure (including ones Operator 17.1
or 18.0.0 blocked after a failed unpack) and leaves security blocks in place. It also lists what
about the installation keeps updates from arriving (a temporary copy, another copy running, Open
at login starting another copy), then checks for updates.

### If 17.1 or 18.0.0 blocked a release on your Mac

Operator 17.1 and 18.0.0 blocked a release for good after any failure, including a failed
unpack, and then said *up to date*. Their code cannot change on your Mac, but the block applies
only to that build: 18.0.1 is a new build, so they download, verify and install it normally.
18.0.1 then reads their history, shows the earlier block with its reason, and treats an unpack
failure as temporary.

On a Mac with enough space and one copy of Operator, the published 18.0.0 archive unpacks
cleanly with 17.1's own updater. In testing on macOS 26 (Apple silicon), two conditions made
`ditto` fail, and 17.1 then blocked the release:

- **Two unpacks at the same time into the same folder.** This happens when two copies of
  Operator are running, for example a translocated copy and the one in Applications. `ditto`
  reports `File exists`.
- **A volume without room for the unpacked app**, about 180 MB. `ditto` reports `No space left
  on device`.

18.0.1 prevents both. Only one copy unpacks at a time, each unpack goes into its own folder, and
free space is checked before the unpack starts. The reason 17.1 or 18.0.0 recorded on your Mac is
in `~/.operator/updates/history.json`, in the entry whose event is `rejected`.

## What does not cause a rollback

Going back only helps when the new version is at fault. v18 keeps the new version, and tells you,
when a check fails for a reason outside it: another process holds Operator's background service
and is not one Operator may stop, or a newer Operator core is already running. Before v18 these
cases rolled back for nothing.

## Going back yourself

**Go Back to Previous Version** (menu, or Settings → Updates) reinstalls the version kept from the
last update, through the same transaction, keeping your data (tasks and memories written since the
update included). The update history in Settings → Updates lists what was downloaded, installed,
refused or rolled back.

## Signing

Releases are signed in GitHub Actions with the update key and code-signing certificate stored as
repository secrets (set up once with `scripts/release/setup-signing.sh`). The private key never
leaves those secrets and the owner's offline backup. Operator never installs an unsigned or
differently signed update, and there is no setting to allow one.

## Tests

`tests/integration/update-install.test.js` (install, health-check failure, crash on launch, the
"held by another process" case, an interrupted install, low disk space, a failing migration,
tampering and replay, macOS code-signing identity), `tests/integration/update-v17.test.js` (an
installed v16 updates to a v17-style bundle and back) and `tests/integration/update-17_1.test.js`
(an installed 17.1, with its own updater, updates to this build, keeps its data, and goes back).
