# Canvas workspaces + agent links — design

Date: 2026-12-09 · Status: draft, awaiting owner approval

## Intent

Today every workspace is a split tree: panes tile the window, sized only by
split ratios. The owner wants each workspace to be a **Figma-like canvas**
with panels floating on it, freely moved and resized, and wants **agents in
those panels to work together by talking to each other through events**:
one agent finishes a turn, its answer is delivered as a prompt to the agents
subscribed to it, they answer, and so on. The Office view is removed.

The why: chaining agents (implementer → reviewer, two agents discussing a
design) is done by hand today (copying answers between panes). The canvas is
the surface on which those links are drawn and seen.

## Goals

1. Every workspace is a canvas (full replacement of the split layout).
2. Panels: move by title bar, resize by edges/corners, bring to front on click.
3. Pan (drag empty background) and zoom (Ctrl+wheel; zoom indicator + reset).
4. Per-panel **fullscreen**: a title-bar button (and shortcut) makes the panel
   fill the workspace area; again returns it to its canvas place.
5. **Links**: drag from a panel's edge handle onto another panel to create a
   subscription arrow (source → subscriber). Bidirectional = two links.
6. **Agent conversation protocol**: when a linked source agent's turn ends and
   its last answer says a reply is wanted, that answer is delivered to every
   subscriber as a wrapped prompt.
7. Safety: per-link round cap (default 10) and a stop control on each link.
8. Office view removed entirely.

## Non-goals (this round)

- Agent-chosen recipients (`to=`): the format reserves the slot; routing is by
  arrows only.
- Events other than "agent turn ended" (waiting, process exit, output match):
  the event model must allow adding them, but only turn-end is wired.
- Multi-select, alignment guides, grouping, minimap.
- Links between workspaces.

## Anti-goals

- Blurry or mis-clicking terminals at non-100% zoom (no CSS `transform: scale`
  of xterm).
- Agents looping forever: a missing protocol tag must stop, never continue.
- Existing users losing their layout: their split/tab layouts must come up
  looking the same after the upgrade.
- Remote (phone) features breaking: list/peek/answer/prompt keep working.

## Constraints (from CLAUDE.md)

- Rule 2 (PaneSpec 4-place sync) applies to any PaneSpec change; rule 3 (no
  `Option` in tagged enums in TOML).
- Rule 16: any new `#[tauri::command]` starts with `guard_local`.
- Rule 19: the transcript reader lives in `remote/chat.rs` with strict path
  vetting; reuse it, don't write a second reader.
- Rule 6: shortcut changes touch main.ts, TerminalPane block list,
  shortcutList.ts, palette, i18n, 3 READMEs. Rule 7: 13 languages.
- Rule 14: a pane shown after being hidden needs `scheduleFit()`, not `fit()`
  (applies to fullscreen toggle and zoom-card ↔ live switches).
- `merge_layouts_from` must carry the new workspace geometry.

## Approaches considered

**Canvas rendering**
- (Chosen) Hand-rolled: a world layer of absolutely positioned panel elements;
  positions/sizes computed as `world * zoom` in px; links on one SVG overlay;
  drags via existing `src/office/pointerDrag.ts` (`followPointer`, moved out of
  `office/` before deletion). No new dependency.
- Node-editor library (React Flow etc.): rejected, app is vanilla TS, no React.
- Generic pan/zoom library: rejected, they scale with CSS transforms, which
  conflicts with the font-based zoom below.

**Event routing**
- (Chosen) Frontend router: triggered from `WorkspaceManager.applyAgents`
  turn-end transitions; reads the last answer through a new guarded command
  backed by the `remote/chat.rs` reader; delivers via `sendToPane` (which
  already has the readiness gate).
- Backend router in Rust on the hook `Stop` event: rejected, delivery must go
  through the page anyway (one more round trip, duplicated readiness logic).

**Layout replacement** (owner's choice): full replacement over a per-workspace
split/canvas switch.

## Design

### Data model

`Workspace` gains a canvas instead of the tree:

```
Workspace { ..., panels: Vec<CanvasPanel>, links: Vec<AgentLink>,
            view: CanvasView }
CanvasPanel { spec: PaneSpec, x: f64, y: f64, w: f64, h: f64, z: u32 }
AgentLink   { id, from: pane_id, to: pane_id, max_rounds: u32 (default 10),
              enabled: bool }
CanvasView  { pan_x, pan_y, zoom }   // per workspace, persisted
```

World units are CSS px at zoom 1. `root: LayoutNode` stays readable for
migration only. **Migration** (on load, when `panels` is empty and `root`
holds panes): lay the tree out into a reference rect (1600×900 world px) by
its split ratios; each pane becomes a panel at its computed rect; a `Tabs`
node's children are laid side by side inside the tab node's rect (split
evenly along its longer side). After migration `root` is no longer written
(builder's call whether to keep a compat field or bump `CONFIG_VERSION`;
rule 8 suggests a bump since `root`'s meaning changes).

Fullscreen state is runtime only (not persisted).

### Canvas behaviour

- Pan: drag empty background (also middle-drag anywhere; Space+drag).
- Zoom: Ctrl+wheel around the cursor, range 25%–200%, `Ctrl+0` resets to 100%.
- **Font-based zoom**: a panel's on-screen box is `w*zoom × h*zoom`; a
  terminal's font size is `base * zoom`, so cols/rows stay constant (no PTY
  resize while zooming) and text stays crisp. Below an effective font size of
  ~6px the panel renders as a **card** (title, agent kind/status, cwd) instead
  of the live terminal. Other pane kinds (editor, files, git) scale their
  font the same way where they have one; otherwise card.
- Native/embedded browser panes (OS child windows) cannot follow pan/zoom
  smoothly: shown live only at 100% and while not being panned; otherwise a
  placeholder card. They are repositioned to the panel rect on pan/zoom end.
- Move: drag title bar. Resize: 8 handles. Minimum panel size 240×120 world.
  Resizing a terminal refits cols/rows (normal PTY resize) on drag end.
- Click raises z. Focus/active-pane semantics stay as today (`activePane`).
- Fullscreen: title-bar `⤢` button + shortcut (builder picks a free
  Ctrl+Shift key per rule 6, e.g. Ctrl+Shift+F if free); fills the workspace
  area, other panels hidden; Esc-free toggle (same button/shortcut) back.
- New panel placement: Ctrl+Shift+H / V become "new panel to the right /
  below the active panel" (same size, auto-shifted if overlapping). New tab
  (Ctrl+Shift+T) becomes "new panel" at the viewport centre. Close pane as
  today. The tab feature (`PaneGroup`) is removed.
- Fan-out (`src/fanout/layout`) places its lanes as a grid of panels instead
  of splits. Diff review / target pick, agent tree, inbox, sections, remote
  pane lists switch from tree walks to the panel list.

### Links

- Each panel has a connector handle on its right edge (visible on hover).
  Dragging it onto another panel creates `AgentLink{from,to}`. Self-links and
  duplicates are refused.
- Drawn as SVG curves source → subscriber with an arrowhead; a pulse
  animation while a message is in flight; a round counter badge.
- Click a link: popover with enabled toggle (stop/resume), max rounds, reset
  counter, delete. Deleting a panel deletes its links.
- Links are allowed only between terminal panels; they only fire when the
  source pane has an agent lead (Claude/Codex) whose transcript can be read.

### Event model

A small typed bus `src/canvas/events.ts`:

```
type PaneEvent =
  | { kind: "agent-turn-ended", paneId, agent, at }   // wired now
  // future: "agent-waiting", "process-exited", "output-matched"
subscribe(kind, handler) → unsubscribe
```

`WorkspaceManager.applyAgents` emits `agent-turn-ended` on a Claude lead's
`working → done|idle` transition (the same transition `noteAgentsForOffice`
uses today). For a Codex lead it is emitted when the pane status reaches
`done` (see "Calls settled" below). The link router is one subscriber.

### Conversation protocol

**Delivery format** (prompt typed into the subscriber):

```
[ymux-msg from="<source title>" round=<n> link=<link id>]
<source agent's last answer, verbatim>
[/ymux-msg]
(ymux protocol) This message came from another agent. Answer it. End your
answer with exactly one line: [ymux-reply: yes] if you want the other agent
to answer you, or [ymux-reply: no] if the exchange is finished.
```

Format reserves `to=` for later: `[ymux-reply: yes to="<title>"]` is parsed
but routing ignores `to` this round.

**Router** (`src/canvas/linkRouter.ts`, pure decisions + thin wiring):

1. On `agent-turn-ended` for pane P, find enabled links with `from == P`.
2. Read P's last assistant answer via new command `canvas_last_answer(paneId)`
   (guard_local; resolves the transcript exactly like `remote::chat`'s
   resolve/open vetting, returns the last assistant text of the latest turn,
   cleaned but **not** redacted — it stays on this machine; size cap 32 KiB,
   longer answers truncated with a marker). Must work when remote is off
   (independent of `share_chat`).
3. Decide (owner's choice, 2026-12-09: conversations are **started
   explicitly**, never by an ordinary turn):
   - A chain exists only after the user picks **"Start conversation with
     linked agents"** on pane P (right-click menu on the panel/terminal and
     palette). That opens a small prompt box. The text is sent to P with the
     protocol rules appended (same rules block as the delivery format, minus
     the `[ymux-msg]` wrapper), and P is marked as in a chain.
   - A turn end of a pane that is not in a chain forwards nothing. Ordinary
     prompts typed into a linked pane never leave it.
   - In a chain, every hop (the first included) requires the last non-empty
     line to match `[ymux-reply: yes…]`. `no`, missing or malformed means
     stop, and the chain ends for both panes.
   - Link's round counter `< max_rounds`, else stop and mark the link
     "capped".
4. Strip the protocol line from the forwarded text, wrap, `sendToPane(to,
   text, submit=true, origin={from:P, kind:"link"})`. If the subscriber is
   busy (`sendToPane` readiness gate says not ready) queue it per subscriber
   (existing queued-prompt path) rather than drop.
5. A subscriber that receives a delivery joins the chain. Human input typed
   into a pane in a chain (`onUserInput`; link deliveries and queued link
   prompts don't count) takes that pane out of the chain. Its next turn end
   forwards nothing. "Stop all links" and a link's stop also end the chain.

Round counter = number of deliveries on that link since the chain started;
shown on the link badge; reset by human input or the popover.

### Office removal

Delete `src/office/` and `src/i18n/funStrings.ts`, their CSS, i18n keys,
Ctrl+Shift+O (main.ts, TerminalPane block list, shortcutList, palette,
READMEs), the WorkspaceBar button, WorkspaceManager office hooks
(`openOffice`, `sendFromOffice`, `deliverToOffice`, `noteAgentsForOffice`,
`officeLog`, funStore/heroModel calls, `flushFunStore` in main.ts), and the
CLAUDE.md office paragraph. **Keep and move** what others use:
`peekKeys` (`menuOptions`, `menuQuestion`, `sameOption` → used by
`remoteOps.ts`, move to `src/remote/` or `src/terminal/`), `pointerDrag`
(→ `src/ui/`), and anything `agentTiming`, `quitGuard`, `activityModel`,
`remote/*` import. `answerNotesSubmit` behaviour for Office keys goes;
the phone path keeps it. localStorage keys of the office are left as is
(harmless) — builder's call to clear them.

## Testing

- Rust: TOML round-trip of `panels/links/view`; migration of split + tabs
  trees into rects (fixture); `canvas_last_answer` against Claude and Codex
  transcript fixtures (last answer of last turn, truncation); guard test
  coverage is automatic.
- Frontend: canvas geometry model (pan/zoom math, hit-test, min size, new
  panel placement, card threshold); link model (create/refuse/delete with
  panel); protocol parser (`yes`, `no`, missing, malformed, `to=`, tag not on
  last line); router decisions (first hop, cap, human reset, disabled link,
  busy subscriber queues); existing suites updated for tree → panel list.
- Manual GUI: drag/resize/zoom/fullscreen, xterm crispness at 50%/150%,
  native browser placeholder, two Claude panes linked both ways reaching
  `no`, cap at 10, upgrade of an existing config.

## Calls settled after the builder check (author's calls)

- **Cards are a visual overlay only.** The live xterm stays mounted (hidden)
  under a card and for off-screen panels, so remote peek/answer, the status
  machine, the dialog check and scrollback persistence keep working.
  Showing it again uses `scheduleFit()` (rule 14).
- **Zoom pins cols/rows.** While zooming, the on-screen box of a terminal is
  derived from its current cols/rows × the cell metrics at the zoomed font
  size (plus chrome), not from `w*zoom`. No fit/PTY resize happens during or
  after a zoom gesture. `w/h` in world px is refreshed from the box at zoom
  1. A PTY resize only happens on a user resize drag end.
- **Round cap is per link per chain**: A↔B with cap 10 can make up to 10 hops
  each way before either link caps.
- **Transcript timing**: `canvas_last_answer` takes the turn-end time. If the
  newest assistant text is older than that, the frontend retries every 300 ms
  for up to 3 s, then gives up silently (link badge shows "no answer").
  The resolve/open vetting in `remote/chat.rs` is refactored into a function
  that does not depend on `share_chat` or the remote link. The remote path
  keeps its own `share_chat` check.
- **Migration** lays the tree into the workspace area's actual size at the
  time of migration (fallback 1600×900). Tab children side by side is
  accepted. `root` is left as it was in the file (never rewritten after
  migration), so a downgrade still finds the old layout. A `CONFIG_VERSION`
  bump is not needed for this.
- **Autonomy**: link deliveries are not reviewed by a human. That is the
  feature. On top of the per-link stop there is one **"stop all links"**
  control in the canvas toolbar, plus a palette command.
- **Codex is in scope (owner, 2026-12-09)**, as source and subscriber.
  Claude's turn end comes from the hook (`Stop`). For Codex (a process-scan
  lead with no status of its own), turn end is the pane status reaching
  `done` (the same quiet-decay signal the remote `status` uses), confirmed
  by the bound rollout having a final assistant message newer than the last
  delivery. Only tracker-bound Codex sessions qualify (rule 17's fail-closed
  binding). A Codex pane with no binding shows the link as "waiting for
  session", and nothing is forwarded from it. A Codex hand-off may be a few
  seconds late. Tests need a Codex rollout fixture for `canvas_last_answer`
  and router cases for the Codex trigger.
- **Placement**: split shortcuts place relative to the active panel. Anything
  without an anchor (new panel, remote, launcher) goes at the viewport centre,
  shifted to avoid overlap. Fan-out places its grid starting at the viewport
  centre.

## Left to the builder

File layout under `src/canvas/`, exact visuals (grid dots, handle style,
colours via existing theme vars), card content details, the fullscreen
shortcut key, how compat for `root` is kept, order of work (suggested:
office removal → data model + migration → canvas render → consumers of the
tree → links/router).
