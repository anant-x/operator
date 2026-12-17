# Troubleshooting

Start with **Health** in the app. It checks ten parts of Operator from their real state
(installation, background service, agents, tasks, Chrome connection, AI providers, shared
settings, updates, disk space, macOS permissions). A part it could not check is shown as
*Unknown*, never as healthy. Each problem shows what is wrong, the probable cause, the evidence,
what Operator already tried, and the next step, with a diagnostic id that also appears in the
recovery journal and in an exported report.

**Repair All** runs every repair that is safe to run without asking, in dependency order
(installation, then the background service, then the agents, settings, Chrome, providers). For
the rest it lists the decisions that are yours, each with its button. Operator also runs the safe
repairs on its own when a check fails, at most a few times an hour with growing gaps, and records
every attempt in `~/.operator/health/recoveries.jsonl`.

## Common situations

| You see | Why | What Operator does | What you do |
|---|---|---|---|
| *This copy is not the installed Operator* | You opened a second copy (for example from Downloads) | Uses the running service without taking it over; does not update itself | **Switch to the installed Operator**, then archive the extra copy from Health |
| *macOS is running Operator from a temporary copy* | App Translocation: the app was opened without being moved in Finder | Finds the original; points nothing at the temporary path; never changes macOS's checks | Follow the case shown ([App Translocation](INSTALL.md#app-translocation)) |
| Update *could not be installed — can be retried* | A temporary failure (unpacking, disk, a check that could not run) happened five times | Keeps the release offered; records each failure with its full output | **Retry Update**; if it keeps failing, **Repair Updater**, then export a report |
| Update *could not be installed* (not retried) | The release failed a security or data check (signature, identity, build, migration), confirmed on a fresh unpack | Blocks that release only; the next one is offered | Nothing; the reason is shown. Export a report if it looks wrong |
| Update *waiting* for another copy | Another copy of Operator is working on the same update | Waits for it | Quit the other copy, or **Repair Updater** if that copy is gone |
| *Another program holds Operator's background service* | A process that is not a verified operatord holds the lock | Does not stop it (it cannot prove what it is) | Quit the program named in the evidence, or restart the Mac |
| *The background service is not answering* (hung) | operatord is stuck | Verifies it is really operatord, stops it (graceful, then forced) and starts a fresh one | Nothing; if it repeats, export a report |
| *Safe mode* | The service crashed three times in ten minutes | Starts without agents so it stays up | Review recent failures in Health, then **Leave safe mode** |
| *A newer Operator core is running* | A newer version is installed elsewhere and running | Leaves it alone (never downgrades) | Use the newest installed Operator |
| Agents restarting or failed | The agent host keeps exiting | Restarts the agents; if that fails, offers to restart the service | If it persists, export a report: the agent log shows why |
| Chrome *Needs repair* | Chrome's connection file or launcher is missing or wrong | Rewrites them for the installed Operator | If still not connected: **Repair Chrome Connection** |
| Chrome *Not running* | Chrome is closed, or the extension is off (also when Developer mode was turned off) | Reconnects by itself when Chrome opens | Open Chrome; check the extension is on in `chrome://extensions` |
| Chrome *Not answering* | The extension stopped answering heartbeats | — | **Repair Chrome Connection** |
| A provider *key refused* or *quota exceeded* | The provider rejected the key or the account is out of credit | Stops using that provider; others carry on | Renew the key or the credit in Connections |
| *Model no longer available* | The provider retired it | Uses the replacement the provider names if it costs no more; otherwise asks | Answer the question, or choose a model |
| Tasks *waiting to retry* | Network down, the Mac slept, a provider busy, Chrome closed | Retries without using up attempts, waiting longer each time | Nothing, unless it lasts; the reason is shown |
| A task *needs reconciliation* | An action (a send, a submit) was started but its result never came back | Will not repeat it automatically | Confirm whether it happened; the task continues accordingly |
| *Memory pressure* | macOS is short of memory | Runs one task at a time, or starts none while critical | Quit apps or close tabs you do not need |
| Update *waiting for disk space* | Not enough room for the update transaction | Downloads and stops nothing | Free the space shown |
| *Operator could not be opened* (Gatekeeper) | The app is signed but not notarized | — | System Settings → Privacy & Security → **Open Anyway** (Health offers **Show in Finder**) |

## Exporting a diagnostic report

**Health → Export diagnostic report** writes a redacted JSON report to `~/.operator/diagnostics/`
with the health results, recovery journal, recent logs, installation facts and versions. Keys,
tokens, emails, phone numbers and your home path are removed; the report counts what it removed
([Security](SECURITY.md#diagnostic-reports)).

## From a terminal

```bash
/Applications/Operator.app/Contents/Helpers/operatord inspect
```

prints what state the background service is in (`healthy`, `not_running`, `stale_socket`,
`stale_lock`, `hung`, `stopping`, `foreign_holder`) and why, without changing anything.

## What Operator cannot fix by itself

- Gatekeeper's first-launch block, macOS permissions (Screen Recording, Accessibility) and Chrome's
  Developer mode: these are your decisions by design.
- A refused or expired key, or an exhausted account: only you can renew them.
- A program other than Operator holding Operator's lock: Operator does not stop processes it
  cannot identify.
- A power cut in the instant an update swaps the app: see [Limitations](LIMITATIONS.md).
