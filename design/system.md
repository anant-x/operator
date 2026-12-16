# Operator design system (v17)

Operator is a system that works on your behalf while you do something else. The interface
answers two questions, in this order: does anything need me, and what has Operator done.
Everything visual serves those two questions.

The tokens live in `apps/workspace/styles/tokens.css`. Components live in
`apps/workspace/styles/app.css`. The artwork is in `design/identity/`, and
`node design/identity/render.mjs` renders every raster from it (the window icons, the
`Operator.icns` iconset, the menu-bar templates and the interface's own copies).

## Identity

**The mark is a ring with a single gilt node on it.** The ring is Operator's continuous
watch over your accounts and your computer. The node is the one thing it is attending
to now. The mark has no robot, face, spark or brain. It has to read at 16 px in the menu bar.

- `icon.svg`: the application icon. A graphite ring on an obsidian squircle, with a
  metallic gilt node.
- `icon-small.svg`: the same drawing with heavier strokes, for 16 and 32 px.
- `mark.svg`: the ring and node alone, used in the sidebar and the command window.
- `tray-template.svg` and `tray-active-template.svg`: the menu-bar images. They are black on
  transparent so macOS can tint them. The active one fills the node while an agent is working.

The same drawing is reused as the interface's instrument (below), as the loading animation
and in notifications. One drawing means one identity.

## Color

There are three themes on one structure: **Obsidian** (the default), **Graphite** and
**Light**. "System" follows the macOS appearance, using Obsidian when it is dark.

| Role | Obsidian | Graphite | Light | Use |
|---|---|---|---|---|
| `--bg` | `#0E0E10` | `#1B1B1F` | `#F5F4F1` | Window background |
| `--surface` | `#17171B` | `#232328` | `#FFFFFF` | Sidebar, inputs, panels |
| `--raised` | `#1F1F24` | `#2A2A30` | `#FFFFFF` | Sheets, menus, the selected nav item |
| `--line` | `#2B2B31` | `#36363D` | `#E2E0DA` | Control borders |
| `--text` | `#ECEAE4` | `#EEEDE8` | `#19191C` | Primary text |
| `--text-3` | `#8C8C95` | `#92929B` | `#6B6B74` | Secondary text; meets 4.5:1 on `--bg` |
| `--gilt` | `#C9A45C` | `#D1AE68` | `#86642A` | The only accent; meets 4.5:1 as text |

**Gilt is never decoration.** It means one of two things: where Operator's attention is (the
orbit node, a running task, the selected route) or where yours should be (the count of
decisions waiting, the focused control, the Resume button). If gilt appears for any other
reason, take it out.

The state colors (`--ok`, `--bad`, `--wait`, `--warn`) are used only for state: done,
failed, needs you and degraded. They always appear next to a word, never as color alone.

## Type

The interface uses the platform's own face (SF Pro on macOS), so it reads as part of the
system. Its personality comes from contrast in scale and weight, not from a novelty font.

- Body: 13 px, line-height 1.45, the macOS default size.
- Scale: ratio 1.2 from 13 px (11, 12, 13, 15, 18, 22, 32, 46).
- Section titles (`h1`): 32 px at weight 300. They are light and large, so a page announces
  itself without shouting.
- Figures: 32 px at weight 200. A number is the subject, and its label sits below it in 12 px.
- Measure: running text is limited to 72 characters.
- Sentence case everywhere. Labels are never all caps, and there are no eyebrow labels above
  headings.

## Space, radius and depth

- Spacing uses a 4 px grid (`--s-1` to `--s-8`). Gaps between sections are 32 px, and gaps
  between rows come from padding, not from margins.
- Radius encodes hierarchy: controls are 6 px, rows 8 px and sheets 14 px. A larger radius
  means a larger, more temporary object.
- Depth: only sheets (the drawer, palette, menus and toasts) cast a shadow. Everything else
  sits flat on the background and is separated by hairlines.
- Lists are rows separated by hairlines, not cards. A card would imply each item is an object
  to move around. These are records to read.

## The instrument

The Overview opens with the orbit, which is the mark drawn as a live instrument:

- each running, waiting or queued task is an arc on the ring, its length and order following
  the queue;
- the gilt node marks the current focus;
- selecting an arc opens that task's execution receipt.

The orbit is the one place the interface spends boldness. Everything around it is quiet.

## Motion

There is one curve (`cubic-bezier(.2,.7,.2,1)`) and three durations: 120 ms for controls,
220 ms for sheets and 600 ms for the loading draw.

- **Loading:** the ring draws itself once and the node settles onto it, then the window
  appears.
- **Working:** the orbit rotates slowly only while an agent is working, so motion itself
  means activity.
- **Responses:** sheets slide in when you open them, and toasts confirm what you did, using
  the same verb as the button.
- Nothing animates on its own for decoration. Reduce motion (in the system settings or in
  Operator's settings) turns off every animation.

## Components

| Component | Where | Notes |
|---|---|---|
| Sidebar navigation | All windows | Eleven sections. ⌘1 to ⌘9 and ⌘0 jump between them. It collapses to icons below 1000 px. |
| Title bar | Main window | Breadcrumb, the command window button with its shortcut, and **Stop all**. Stopping takes one press; resuming asks once. |
| Banners | Under the title bar | Shown when Operator is stopped and when the desktop host is restarting. Each says what happened and what to do. |
| Row | Every list | Lead (state chip or dot), title, one line of detail, meta on the right. Opens on Enter. A context menu opens on right-click, Shift+F10 or the menu key. |
| Figure | Overview, Life | A value with a label. A missing value reads "Not recorded", never 0. |
| Drawer | Receipts, details, confirmations | Traps focus; Esc closes it and focus returns to where it was. |
| Palette | ⌘K | Sections, actions, themes, and memory search after three characters. |
| Composer | Command, command window | Text, a route Operator suggests (or a schedule), attachments, a screenshot and hold-to-talk. |
| Segmented control | Settings, Connections | A radio group of native buttons, one per option, reachable with Tab. |

## Writing

- Name things by what you get, not how they are built: "Stop all", "Needs you", "What changed".
- A button says exactly what happens, and the toast repeats that verb: Approve → "Approved",
  Remove → "Removed".
- Measured values and estimates are labeled differently. "Confirmed" means it was seen in your
  accounts or confirmed by you. "Estimated" is always written out.
- Empty states say what will fill them and how to start: "No agents are running. Agents start
  once a model provider has a key."
- Errors say what went wrong and what to do, in Operator's voice, without apologizing.

## Accessibility

- Text contrast is at least 4.5:1 in every theme, including the secondary text.
- Every control can be reached and used from the keyboard. Focus is always visible as a
  2 px gilt outline.
- State is never shown by color alone.
- Live regions announce state changes: stopped or resumed, how many agents are working, and how many decisions are waiting.
- Reduce motion is honored from the system setting and from Operator's own setting.

## Checking the interface

`npm run test:visual` (with `OPERATOR_CHROMIUM` set to a Chromium binary) starts the real
desktop host and daemon. It seeds them with records, opens every section at 1440×900, 1100×720
and 880×600, and saves screenshots. It fails on any page error, on a broken stop or resume, and
on a broken schedule from the command window.
