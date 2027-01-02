# Security model

Operator acts for you in your own accounts. Its security rests on a few rules that v18 keeps
intact: every reliability repair in v18 was added *around* them, and none of them was relaxed to
make a repair easier.

## What Operator protects, and from whom

| Asset | Threat | Protection |
|---|---|---|
| Your API keys | Other software reading files; keys ending up in logs or shared reports | Stored only in the macOS keychain (service `operator`). Never written to Operator's files or logs; diagnostic exports are redacted |
| Your accounts in Chrome | Another extension or program driving them through Operator | Chrome starts Operator's host only for Operator's fixed extension id; the extension must pair (a one-time secret, issued only during a ten-minute window you open); agents act only on sites you allowed |
| The background service | Another local user or program giving it commands | A Unix socket in a folder only you can read (`umask 077`, owner checked), plus a token file; owner-level actions (stopping the service, changing workers) need a separate owner token |
| Consequential actions (sending, paying, deleting, submitting) | An agent acting without permission, or acting twice | Each goes through the authorization policy (it asks you unless a standing authorization covers it), is journaled with an idempotency key before it runs, and is verified afterwards. An action whose outcome is unknown is never repeated automatically: it waits for reconciliation |
| The app itself | A tampered or downgraded update | Signed feed with a sequence number, signed archives bound to build and checksum, the same code-signing identity required, migrations rehearsed, rollback on failure. There is no way to install an unsigned update |
| Other processes on your Mac | A repair killing the wrong program | See below |

## Rules the repairs follow

- **Only verified Operator processes are signalled.** Before stopping a process, Operator checks
  that the pid still belongs to the process it recorded: the executable must be `operatord` (or
  the agent host it started) and its start time must match the lock record, so a reused pid or an
  unrelated program with a similar name is never signalled. Stopping is graceful first (SIGTERM,
  a bounded wait) and forceful only for that verified process.
- **Nothing is deleted.** Extra app copies are archived (renamed, with a manifest) and can be
  restored. Update backups of your database are kept.
- **Nothing consequential happens without you.** Automatic repairs are limited to safe steps:
  starting the service, restarting the agents, rewriting Chrome's connection files for the
  installed copy, pointing Open at login at the installed copy, reading model lists, migrating
  settings. Restarting the service while tasks run, archiving or quitting another copy, leaving
  safe mode, and anything that lets a new browser pair, wait for your confirmation. Automatic
  repairs never open a window.
- **No paid model without permission.** A retired model is replaced automatically only by one that
  costs no more; otherwise you are asked (see [Providers](PROVIDERS.md)).
- **macOS stays in charge.** Operator does not remove the quarantine flag from the app you
  download, bypass Gatekeeper or notarization, or change Chrome's security settings. Where macOS
  or Chrome needs you (Open Anyway, Developer mode, Screen Recording and Accessibility
  permissions), Operator shows the step and opens the right settings page.
- **Safety refusals are respected.** A provider's content-policy refusal is not routed around to
  another provider.

## Diagnostic reports

**Health → Export diagnostic report** writes a JSON report to `~/.operator/diagnostics/`. It is meant to
be shareable: values under secret-sounding names are dropped whole; API keys, tokens, email
addresses, phone numbers, URL query values and your home folder's path are replaced in every
string; and the report counts what it removed. Review it before you share it anyway.

## Credentials in the repository

The repository contains no credentials. Release signing keys exist only as GitHub Actions secrets
and in the owner's offline backup. Tests build any key-shaped value at run time and use local fake
providers; no test talks to a real provider or account.

## What the approval gate looks at, and what it does not

A browser action asks when the element's own label, in English or Chinese, says it sends, submits,
enrols, drops, buys, pays, deletes or changes account security, or when it is a form's submit
button. Full-width, zero-width and look-alike letters are read as a person reads them, and Enter or
Space on a button counts as a click. A button whose label Operator does not know asks as well.
What runs without asking is a short list: looking, moving around, backing out, and opening a page or
a list to pick from ("Manage courses", "Select a group"). "Select plan" may settle the choice, and
"Show grades to students" is for others to see, so both ask. So does any link that carries an
anti-forgery token, whatever it says.

An approval is for one element, in one row, on one page, and it says which: `Click "Drop" next to
"COMP1011 Programming"`. Right before acting, both engines compare the element with the one that was
approved: its label, the text of its row, and the page's whole address. If it only moved (a banner or
a new row on top), it is found again. If its row or the address changed while the approval waited,
nothing is done. Clocks, ages ("2 minutes ago") and counters ("12 seats left") do not count as a
change; prices and amounts do. A long section goes by its headings. Rows that read alike in every way
are told apart by what they carry unseen (a record's id) or by the element itself. If the site gives
them nothing of the kind and reuses the element for another record, Operator cannot tell.

A consequential action the server answers with an HTTP error is never reported as done. The app's own
agent records it as "may or may not have happened", which has to be settled before anything like it is
tried again. A failed request whose path names a tracker (`/telemetry/…`, `/beacon`) is ignored when
another request went through.

It does not catch everything: it goes by the label, so a button that says "View" and does something
else gets through, and tick boxes, tabs and plain links do not ask. A server error that arrives after the page was checked is not seen either. In the extension's **Full
autonomy** mode (its default for tasks started in the side panel) submits and course changes do not
ask; money, passwords and account deletion always do. Tasks from the app always go through the
app's policy.
