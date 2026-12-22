// Remote server: carrying out one authorised command. The backend has already
// checked the device, its capability and the request's shape; this decides
// what the app does and always returns the protocol's reply data, never
// throws (a failure is the op's failure shape: the backend gives up after 5 s).
//
// Nothing here focuses a pane, switches workspace or waits for a frame, so it
// works for a pane of a background workspace and with the window in the tray.

import {
  FREE_TEXT_EMPTY,
  autoContinueCountdown,
  fillTarget,
  formSteps,
  menuOptions,
  menuQuestion,
  pointerOnText,
  sameOption,
  type FillTarget,
} from "../terminal/menuDetect";
import type { AgentPhase } from "../workspace/promptQueue";
import type { RemoteManagerState, RemotePane, RemoteRequest, Uuid } from "../types";
import { dialogOnly } from "../fanout/blockingScreen";
import { forgetDraft, hasDraft } from "../terminal/inputDraft";
import { MenuIds, menuBlock, menuFingerprint, type Gens } from "./menuId";
import {
  MAX_PROMPT_CHARS,
  buildPaneList,
  labelMatches,
  mapSendResult,
  type AnswerResult,
  type LinkResult,
  type ManagerStartResult,
  type ManagerStopResult,
  type PromptResult,
  type RemoteListInput,
} from "./remoteModel";

/// The slice of a TerminalPane the remote ops use.
export interface RemoteTerminal {
  /// One string per terminal row (what menu detection reads).
  screenText(history?: number): string[];
  /// One string per logical line: soft-wrapped rows joined (what is sent out).
  screenLogicalText(history?: number): string[];
  screenBlock(): string | null;
  /// `false`: nothing was written (the real pane returns it).
  typeText(text: string): boolean | void;
  /// One Left or Right arrow, as the terminal's current cursor-keys mode
  /// sends it: a single write.
  typeKey(key: "left" | "right"): boolean | void;
  /// `count` Down arrows in one write (cursor-keys mode as above).
  typeDowns(count: number): boolean | void;
}

/// What the app offers the remote ops (implemented by WorkspaceManager's
/// `remote*` methods).
export interface RemoteHost {
  /// The list input, READ-ONLY: what the last `observe` recorded.
  listInput(): RemoteListInput;
  /// One evaluation of every pane (dialog sightings, reported statuses and
  /// their ages are recorded; panes no longer listed are forgotten). Run on
  /// every trigger and on the scan heartbeat, whether or not a phone is
  /// connected. Returns the list as evaluated.
  observe(): RemotePane[];
  /// The per-pane menu ids (`peek` hands one out, `answer` must echo it).
  menus: MenuIds;
  /// The pane's input generation (`inputGen.ts`): advances on every write to
  /// its terminal. `null` when it cannot be read (an answer is then stale).
  inputGen(id: Uuid): number | null;
  /// The raw lead state of the pane's agent from the agent snapshot (`agentKey`
  /// in `menuId.ts`), not the attention-coerced status. `null` when it cannot
  /// be read (an answer is then stale).
  agentKey(id: Uuid): string | null;
  /// The kind of the pane's lead agent ("claude", "codex", ...); null when none.
  agentKind(id: Uuid): string | null;
  /// The live terminal of a pane, or null when absent or not yet hydrated.
  terminal(id: Uuid): RemoteTerminal | null;
  /// A menu option was typed for the pane from the phone: the host tells the
  /// pane's own status machine that input was submitted when its status is
  /// the pane's (`answerNotesSubmit`). Never focuses or scrolls anything.
  answered(id: Uuid): void;
  phase(id: Uuid): AgentPhase;
  queued(id: Uuid): number;
  /// Add to the pane's prompt queue; false when blank or full.
  enqueue(id: Uuid, text: string): boolean;
  /// `sendToPane` without focusing or switching workspace.
  /// `notAfterMs` (epoch ms): Enter is not pressed after it.
  /// `attachments`: absolute paths of saved pictures, then saved files, typed
  /// before the text.
  send(
    id: Uuid,
    text: string,
    notAfterMs?: number,
    attachments?: readonly string[],
  ): Promise<"sent" | "pasted" | "waiting" | "no-paste" | "gone" | "failed">;
  /// Start an agent-link chain from the pane with `text` (queued like the
  /// desktop's start). `failed`: refused (full queue, blank) or an error.
  linkStart(id: Uuid, text: string): "started" | "none" | "busy" | "gone" | "failed";
  /// Stop every chain the pane is in.
  linkStop(id: Uuid): "stopped" | "none" | "gone";
  /// The manager agent's state as the phone sees it (its llowed is added
  /// by the backend).
  managerState(): RemoteManagerState;
  /// Ask for a start and answer at once; the outcome arrives as the state.
  /// Nothing is switched or focused.
  managerStart(resume: boolean): Promise<ManagerStartResult>;
  /// Stop it (also a start still running); stopped when one was up or starting.
  managerStop(): Promise<ManagerStopResult>;
  /// The PC's "Stop everything": every link chain, Escape to the manager.
  managerStopAll(): ManagerStopResult;
}

export interface PeekReply {
  lines: string[];
  menu: { n: number; label: string; selected: boolean; input: boolean }[];
  /// One appearance of one menu; "" when there is none.
  menu_id: string;
  question: string[];
  blocked: string | null;
  status: RemotePane["status"];
  /// Present only while an agent's question form is up: which `form` steps
  /// would be accepted now.
  form?: { next: boolean; back: boolean };
  /// Present (true) only while a `fill` would be accepted now.
  fill?: true;
}

export const DEFAULT_PEEK_LINES = 80;
export const MAX_PEEK_LINES = 200;

export function list(host: RemoteHost): { panes: RemotePane[]; manager: RemoteManagerState } {
  return { panes: buildPaneList(host.listInput()), manager: host.managerState() };
}

/// What an id is bound to, read now: the menu block, the pane's input
/// generation and its agent's status generation. `null` when any of them
/// cannot be read.
function gensNow(host: RemoteHost, id: Uuid, rows: readonly string[]): Gens | null {
  const input = host.inputGen(id);
  const key = host.agentKey(id);
  if (input === null || key === null) return null;
  host.menus.noteAgent(id, key);
  const options = menuOptions(rows);
  const block = menuBlock(rows);
  // A menu whose surroundings cannot be read could be any other with its labels.
  if (options.length > 0 && block.length === 0) return null;
  return {
    fp: menuFingerprint(options, block),
    input,
    status: host.menus.statusGen(id),
  };
}

export function peek(host: RemoteHost, id: Uuid, lines: number | undefined): PeekReply {
  const status = buildPaneList(host.listInput()).find((p) => p.pane === id)?.status ?? "none";
  const term = host.terminal(id);
  if (!term) return { lines: [], menu: [], menu_id: "", question: [], blocked: null, status };
  const want = Math.min(
    MAX_PEEK_LINES,
    Math.max(1, Number.isFinite(lines) ? Math.floor(lines as number) : DEFAULT_PEEK_LINES),
  );
  // Menus are found on terminal rows (that is what the detector reads); the
  // lines sent out are logical: soft-wrapped rows are joined (nothing more),
  // so redaction sees a soft-wrapped secret whole.
  const rows = term.screenText(MAX_PEEK_LINES);
  const menu = menuOptions(rows);
  const question = menuQuestion(rows);
  // No generations to bind an id to: show the menu but hand out no id.
  const gens = gensNow(host, id, rows);
  const form = formSteps(rows);
  const menuId = gens ? host.menus.issue(id, gens) : "";
  // Always evaluated: it also drops the note of a menu that is gone.
  const leftover = leftoverOn(host, id, rows);
  const fillOk = menuId !== "" && host.agentKind(id) === "claude" && fillTarget(rows) !== null && !leftover;
  return {
    ...(form ? { form } : {}),
    ...(fillOk ? { fill: true as const } : {}),
    lines: term.screenLogicalText(MAX_PEEK_LINES).slice(-want),
    menu: menu.map((o) => ({
      n: Number(o.n),
      label: o.label,
      selected: o.selected,
      input: o.input,
    })),
    menu_id: menuId,
    question,
    blocked: dialogOnly(term.screenBlock()),
    status,
  };
}

/// Type the option number (no Enter, like the menu buttons in `menuDetect`) when
/// `menuId` is the pane's current menu id, all three things it was minted for
/// (the menu block, the pane's input generation, the agent's status
/// generation) are unchanged, AND that very option is still on screen. The id
/// is retired BEFORE anything is typed. Anything in doubt is "stale": a pane
/// whose terminal is not up, no menu found, generations that cannot be read.
/// Options numbered above 9 (typing "10" presses "1" first) and options that
/// open a text field are refused.
export function answer(host: RemoteHost, id: Uuid, n: number, label: string, menuId: string): AnswerResult {
  const term = host.terminal(id);
  if (!term) {
    // Known to the app but its terminal is not up (workspace never opened):
    // the phone's screen is of something this cannot check. Unknown: gone.
    return buildPaneList(host.listInput()).some((p) => p.pane === id) ? "stale" : "gone";
  }
  if (!Number.isInteger(n) || n < 1 || n > 9 || typeof label !== "string") return "failed";
  if (typeof menuId !== "string" || menuId === "") return "stale";
  const rows = term.screenText(MAX_PEEK_LINES);
  const options = menuOptions(rows);
  if (options.length === 0) return "stale";
  const gens = gensNow(host, id, rows);
  if (!gens || !host.menus.holds(id, menuId, gens)) return "stale";
  const o = options.find((x) => x.n === String(n) && labelMatches(x.label, label));
  if (!o) return "stale";
  // Re-check through the same `menuDetect` function that built the options, on a fresh read.
  if (!sameOption(term.screenText(MAX_PEEK_LINES), o)) return "stale";
  if (o.input) return "failed";
  // A digit typed with the pointer on the agent's free-text row goes into that text.
  if (pointerOnText(rows)) return "failed";
  // ... and so does one typed there by a `fill` that was not submitted.
  if (leftoverOn(host, id, rows)) return "failed";
  // One answer per appearance of a menu: retired before the key goes out.
  host.menus.retire(id);
  menuKey(id, () => term.typeText(o.n));
  host.answered(id);
  return "sent";
}

/// A menu key puts no text in the agent's input box (`inputDraft`).
function menuKey(id: Uuid, type: () => void): void {
  const drafted = hasDraft(id);
  type();
  if (!drafted) forgetDraft(id);
}

/// Move the agent's question form one step: exactly one Right (`next`) or Left
/// (`back`) arrow, and only to a form on screen. The checks are `answer`'s (id
/// current, its three bindings unchanged), then a fresh read that must still
/// show a form offering that step. It never ticks, chooses or submits. `failed`:
/// no form, the step is not offered, or the pointer is on the free-text row;
/// `stale` for every other doubt. The id is retired (for a moment only, see
/// `retireStep`) BEFORE the key goes out.
export function formStep(host: RemoteHost, id: Uuid, action: unknown, menuId: string): AnswerResult {
  const term = host.terminal(id);
  if (!term) {
    return buildPaneList(host.listInput()).some((p) => p.pane === id) ? "stale" : "gone";
  }
  if (action !== "next" && action !== "back") return "failed";
  if (typeof menuId !== "string" || menuId === "") return "stale";
  const rows = term.screenText(MAX_PEEK_LINES);
  if (menuOptions(rows).length === 0) return "stale";
  const gens = gensNow(host, id, rows);
  if (!gens || !host.menus.holds(id, menuId, gens)) return "stale";
  if (!formSteps(rows)?.[action]) return "failed";
  if (leftoverOn(host, id, rows)) return "failed";
  // A fresh read, through the same detector, still offering the step.
  if (!formSteps(term.screenText(MAX_PEEK_LINES))?.[action]) return "stale";
  host.menus.retireStep(id);
  menuKey(id, () => term.typeKey(action === "next" ? "right" : "left"));
  return "sent";
}

/// Does the pane's menu still show, on the free-text row, text a `fill` typed
/// and left unsubmitted? Then a digit, an arrow or another fill would land in
/// that text. The record is dropped once the menu is gone.
function leftoverOn(host: RemoteHost, id: Uuid, rows: readonly string[]): boolean {
  const rec = host.menus.leftover(id);
  if (!rec) return false;
  const options = menuOptions(rows);
  if (options.length === 0) {
    host.menus.clearLeftover(id);
    return false;
  }
  const sel = options.find((o) => o.selected);
  return sel !== undefined && Number(sel.n) === rec.n && prefixOfText(sel.label, rec.text);
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/// Is the free-text row's label (an 80-column field: a long text ends in
/// `…`) a non-empty start of `text`, and not the placeholder?
function prefixOfText(label: string, text: string): boolean {
  const l = squash(label.replace(/…+\s*$/, ""));
  return l !== "" && !FREE_TEXT_EMPTY.test(l) && squash(text).startsWith(l);
}

export const FILL_POLL_MS = 100;
export const FILL_POLL_MAX_MS = 1000;
const FILL_MAX_CHARS = 500;

/// Does the row show the whole `text`, or (an 80-column field cuts a long
/// text with `…`) a non-empty start of it ending in `…`? A bare start is not
/// enough: Enter would submit half an answer.
function rowShowsText(label: string, text: string): boolean {
  const t = squash(text);
  if (squash(label) === t) return true;
  return /…\s*$/.test(label) && prefixOfText(label, text);
}

export type FillResult = "sent" | "typed" | "stale" | "gone" | "failed";

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/// Type the phone's own answer into the agent's free-text row (a Claude Code
/// single-select question) and submit it. Checks first, as `answer` does (id
/// current, its three bindings unchanged) plus: a Claude agent, a row that is
/// empty on two fresh reads, no countdown, no text of an earlier `fill` left
/// there, and no leading digit (a lone digit would pick an option, not type).
/// Then: ONE write of the Down arrows that bring the pointer to the row (never
/// its digit), poll until the pointer is on it, ONE plain write of the text,
/// poll until the row shows it, then ONE `\r`. Whatever else moves in between
/// (another write, a status change, the question) ends it `stale` before the
/// text, or `typed` after it: the text is then left on the PC, noted so no
/// `answer`, `form` or `fill` is typed into it. `deadlineMs` ends it `stale`
/// before the text and `typed` after it.
export async function fill(
  host: RemoteHost,
  id: Uuid,
  text: unknown,
  menuId: string,
  deadlineMs?: number,
  now: () => number = Date.now,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<FillResult> {
  const term = host.terminal(id);
  if (!term) {
    return buildPaneList(host.listInput()).some((p) => p.pane === id) ? "stale" : "gone";
  }
  if (typeof text !== "string" || text.trim() === "" || [...text].length > FILL_MAX_CHARS) return "failed";
  // Until the live check (CLAUDE.md rule 19): a first digit might pick an option.
  if (/^[0-9]/.test(text.trimStart()) || /[\x00-\x1f\x7f]/.test(text)) return "failed";
  if (typeof menuId !== "string" || menuId === "") return "stale";
  if (host.agentKind(id) !== "claude") return "failed";
  if (deadlineMs !== undefined && now() >= deadlineMs) return "stale";
  const rows = term.screenText(MAX_PEEK_LINES);
  if (menuOptions(rows).length === 0) return "stale";
  if (autoContinueCountdown(rows)) return "stale";
  const gens = gensNow(host, id, rows);
  if (!gens || !host.menus.holds(id, menuId, gens)) return "stale";
  const target = fillTarget(rows);
  if (!target) return "failed";
  if (leftoverOn(host, id, rows)) return "failed";
  // A fresh read agrees on where the row is and where the pointer sits.
  const again = fillTarget(term.screenText(MAX_PEEK_LINES));
  if (!again || again.n !== target.n || again.pointer !== target.pointer || again.count !== target.count) {
    return "stale";
  }
  const baseOptions = menuOptions(rows).map((o) => `${o.n}\n${o.label}`);
  const baseQuestion = JSON.stringify(menuQuestion(rows));
  let writes = 0;
  // Nothing but our own writes and the pointer may have changed.
  const unchanged = (r: string[]): boolean => {
    const input = host.inputGen(id);
    const key = host.agentKey(id);
    if (input === null || key === null) return false;
    host.menus.noteAgent(id, key);
    if (host.menus.statusGen(id) !== gens.status || input !== gens.input + writes) return false;
    const options = menuOptions(r).map((o) => `${o.n}\n${o.label}`);
    if (options.length !== baseOptions.length) return false;
    for (let i = 0; i < options.length - 1; i++) if (options[i] !== baseOptions[i]) return false;
    return JSON.stringify(menuQuestion(r)) === baseQuestion;
  };
  /// Poll until `ok(rows)`; `stale` as soon as something else moved.
  const until = async (ok: (r: string[]) => boolean): Promise<"ok" | "moved" | "late"> => {
    for (let waited = 0; ; waited += FILL_POLL_MS) {
      const r = term.screenText(MAX_PEEK_LINES);
      if (!unchanged(r)) return "moved";
      if (ok(r)) return "ok";
      if (waited >= FILL_POLL_MAX_MS) return "late";
      await sleep(FILL_POLL_MS);
    }
  };
  host.menus.retireStep(id);
  if (target.pointer < target.n) {
    if (term.typeDowns(target.n - target.pointer) === false) return "stale";
    writes++;
  }
  const onRow = (r: string[]) => {
    const t: FillTarget | null = fillTarget(r);
    return t !== null && t.pointer === target.n && t.n === target.n && t.count === target.count;
  };
  if ((await until(onRow)) !== "ok") return "stale";
  if (deadlineMs !== undefined && now() >= deadlineMs) return "stale";
  if (term.typeText(text) === false) return "stale";
  writes++;
  const typed = (): FillResult => {
    host.menus.noteLeftover(id, target.n, text);
    return "typed";
  };
  const shows = (r: string[]) => {
    const sel = menuOptions(r).find((o) => o.selected);
    return sel !== undefined && Number(sel.n) === target.n && rowShowsText(sel.label, text);
  };
  if ((await until(shows)) !== "ok") return typed();
  if (deadlineMs !== undefined && now() >= deadlineMs) return typed();
  if (term.typeText("\r") === false) return typed();
  host.menus.retire(id);
  host.menus.clearLeftover(id);
  host.answered(id);
  return "sent";
}

/// One Escape, and only to a pane that has an agent: a plain shell is `gone`.
export function interrupt(host: RemoteHost, id: Uuid): "sent" | "gone" {
  const term = host.terminal(id);
  if (!term) return "gone";
  if (host.phase(id) === "none") return "gone";
  term.typeText("\x1b");
  return "sent";
}

/// Deliver a prompt like a user's paste + Enter, only into an agent that is
/// ready. A pane with no agent is `gone` (never a shell: a paste there would
/// run as a command). A permission prompt or dialog is `blocked`. A working
/// agent (or a non-empty queue, which keeps its order) takes the text into the
/// prompt queue when asked, else `waiting`.
export async function prompt(
  host: RemoteHost,
  id: Uuid,
  text: string,
  queue: boolean,
  /// Epoch ms at which the backend answers `timeout` and ignores any later
  /// reply (`deadline_ms` of the request). Nothing is submitted after it.
  deadlineMs?: number,
  now: () => number = Date.now,
  /// Absolute paths of the pictures the phone attached (saved by the desktop).
  /// A prompt with pictures is never queued: a busy agent is `waiting`.
  images: readonly string[] = [],
  /// Absolute paths of the files the phone attached (kept by the desktop);
  /// typed after the pictures, same rules.
  files: readonly string[] = [],
): Promise<PromptResult> {
  const bad = (l: readonly string[]) =>
    !Array.isArray(l) || l.length > 4 || l.some((p) => typeof p !== "string" || p.trim() === "");
  if (bad(images) || bad(files)) return "failed";
  const attachments = [...images, ...files];
  const withAttachments = attachments.length > 0;
  if (typeof text !== "string" || text.length > MAX_PROMPT_CHARS) return "failed";
  // Text may be empty only when there are attachments.
  if (text.trim() === "" && !withAttachments) return "failed";
  if (deadlineMs !== undefined && now() >= deadlineMs) return "failed";
  const term = host.terminal(id);
  if (!term) return "gone";
  const phase = host.phase(id);
  if (phase === "none") return "gone";
  if (phase === "waiting" || term.screenBlock() !== null) return "blocked";
  if (phase === "working" || host.queued(id) > 0) {
    if (!queue || withAttachments) return "waiting";
    return host.enqueue(id, text) ? "queued" : "failed";
  }
  return mapSendResult(await host.send(id, text, deadlineMs, withAttachments ? attachments : undefined));
}

/// Start or stop an agent-link chain. No fit or dialog pre-check is made for
/// a start: it is queued like the desktop's, and the queue delivers when the
/// agent is ready. A pane with no agent is `gone`.
export function link(
  host: RemoteHost,
  id: Uuid,
  action: unknown,
  text: unknown,
  deadlineMs?: number,
  now: () => number = Date.now,
): LinkResult {
  if (action === "start") {
    if (typeof text !== "string" || text.trim() === "" || text.length > MAX_PROMPT_CHARS) return "failed";
    if (deadlineMs !== undefined && now() >= deadlineMs) return "failed";
    if (!host.terminal(id)) return "gone";
    if (host.phase(id) === "none") return "gone";
    return host.linkStart(id, text);
  }
  if (action === "stop") {
    if (!host.terminal(id)) return "gone";
    return host.linkStop(id);
  }
  return "failed";
}

/// Start or stop the manager agent. A start is answered at once (it takes
/// longer than the backend's 5 s): starting and the result arrives as the
/// manager state. The backend has already decided the owner's switch (off),
/// which the page can never answer; a stop needs no switch.
export async function manager(
  host: RemoteHost,
  action: unknown,
  resume: unknown,
): Promise<{ result: ManagerStartResult | ManagerStopResult | "failed" }> {
  if (action === "start" && typeof resume === "boolean") return { result: await host.managerStart(resume) };
  if (action === "stop") return { result: await host.managerStop() };
  if (action === "stop_all") return { result: host.managerStopAll() };
  return { result: "failed" };
}

const FAILURE: Record<RemoteRequest["op"], unknown> = {
  list: { panes: [] },
  peek: { lines: [], menu: [], menu_id: "", question: [], blocked: null, status: "none" },
  answer: { result: "failed" },
  form: { result: "failed" },
  fill: { result: "failed" },
  interrupt: { result: "failed" },
  prompt: { result: "failed" },
  link: { result: "failed" },
  manager: { result: "failed" },
};

/// The reply data for `req`. Never rejects.
export async function handleRequest(host: RemoteHost, req: RemoteRequest): Promise<unknown> {
  try {
    const id = req.pane ?? "";
    switch (req.op) {
      case "list":
        return list(host);
      case "peek":
        return peek(host, id, req.lines);
      case "answer":
        return { result: answer(host, id, req.n ?? 0, req.label ?? "", req.menu_id ?? "") };
      case "form":
        return { result: formStep(host, id, req.action, req.menu_id ?? "") };
      case "fill":
        return {
          result: await fill(
            host,
            id,
            req.text,
            req.menu_id ?? "",
            typeof req.deadline_ms === "number" ? req.deadline_ms : undefined,
          ),
        };
      case "interrupt":
        return { result: interrupt(host, id) };
      case "prompt":
        return {
          result: await prompt(
            host,
            id,
            req.text ?? "",
            req.queue === true,
            typeof req.deadline_ms === "number" ? req.deadline_ms : undefined,
            Date.now,
            req.images ?? [],
            req.files ?? [],
          ),
        };
      case "link":
        return {
          result: link(
            host,
            id,
            req.action,
            req.text,
            typeof req.deadline_ms === "number" ? req.deadline_ms : undefined,
          ),
        };
      case "manager":
        return await manager(host, req.action, req.resume);
      default:
        return { result: "failed" };
    }
  } catch (e) {
    console.warn("remote request failed:", req.op, e);
    return FAILURE[req.op] ?? { result: "failed" };
  }
}
