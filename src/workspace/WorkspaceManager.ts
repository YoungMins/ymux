// Owns all workspaces, their layout trees, and per-workspace pane caches.
// Switching workspaces hides the previous DOM subtree without disposing any
// xterm instances, so scrollback survives — the tmux semantics the user
// explicitly asked for.

import { iconSvg } from "../ui/icons";
import { shouldResume } from "./autoResume";
import { HiddenBuilds } from "./hiddenBuilds";
import type {
  CodexTurnEndedEvent,
  AccountProfile,
  ActivityConfig,
  AgentSnapshot,
  Config,
  DetectedAgent,
  HotKeyDef,
  PaneSpec,
  ShellProfile,
  SplitDir,
  SummarizerConfig,
  Uuid,
  WebhookDestination,
  Workspace,
  CanvasPanel,
} from "../types";
import { defaultActivity, defaultSummarizer } from "../settings/activityModel";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { storageApi, api, canvasApi, chatApi, describeError, fsApi, gitApi } from "../ipc/bridge";
import { reportWriteFailure } from "../ipc/ipcFallback";
import type { ChatCommand, ChatHost, ChatSubagent, ModelChange, ModelOutcome, ModelState, SendOutcome } from "../chat/host";
import { mayBeInterrupted, screenInterrupted, screenRunning, settleInterrupted } from "./interrupted";
import { MAX_PEEK_LINES, answer, fill as fillForm, formStep, interrupt, peek, prompt } from "../remote/remoteOps";
import {
  ChatReadyLatch,
  isChatAgent,
  CHAT_AGENTS,
  startChatRow,
  type StartChatRow,
  LEAD_GRACE_MS,
  LeadGrace,
  chatAvailable,
  chatOpenTarget,
  chatSendOutcome,
  effectiveMode,
  pressFocusesPane,
  MODEL_WAIT_STEPS,
  splitAttachments,
  toggledViewMode,
} from "./chatMode";
import { dropTargetId } from "../terminal/dropTarget";
import { sharedAsDef } from "../library/hotkeys";
import { sharedHotkeys } from "../library/store";
import { TerminalPane, type PendingPromptState } from "../terminal/TerminalPane";
import { clampFontSize, DEFAULT_FONT_SIZE } from "./fontSize";
import { BrowserPane } from "../browser/BrowserPane";
import { EmbeddedBrowserPane } from "../browser/EmbeddedBrowserPane";
import { noteChildFocused, setRefocus, watchMainFocus } from "../browser/focusHandoff";
import { FilesPane, describeFsError } from "../files/FilesPane";
import { baseName, parentPath } from "../files/fileModel";
import { EditorPane } from "../editor/EditorPane";
import { ImagePane } from "../image/ImagePane";
import { isPreviewUrl, previewUnavailableText } from "../preview/previewUrl";
import { NotePane } from "../note/NotePane";
import { clipNoteText, noteTitle } from "../note/noteModel";
import { browserLegacyStore, importLegacyNotes, removeLegacyKeys } from "../note/legacyNotes";
import { TokenMonitorPane } from "../tokenmonitor/TokenMonitor";
import { GitPane } from "../git/GitPane";
import { fileName } from "../editor/editorModel";
import { closePlan, closeResult, type Closable, type CloseChoice } from "../editor/closeGuard";
import { coldDraftEntry, orphanDraftIds } from "../editor/draft";
import type { Pane } from "../layout/Pane";
import { newPane, paneNode } from "../layout/LayoutTree";
import type { HookDirIssue } from "../types";
import { tabLabel } from "../terminal/tabLabel";
import { ALIGN_ACTIONS, alignMinCount, type AlignAction } from "../canvas/align";
import { WorkspaceCanvas, type CanvasHost } from "../canvas/WorkspaceCanvas";
import { DEFAULT_PANEL, MEMO_PANEL, chatPanelSize, isPanelShown, overlaps, placeAtCenter, placeBeside, shrinkToArea, type Point, type Rect, type Size } from "../canvas/geometry";
import { measureArea, migrateWorkspace } from "../canvas/migrate";
import { givenPanelSize, noteGivenPanel } from "./givenPanels";
import { panelMenuEntries } from "../canvas/panelMenu";
import {
  addPanel,
  findPanelSpec,
  mutatePanelSpec,
  panelList,
  panelSpecs,
  raisePanel,
  readingOrder,
  fullscreenAfterInsert,
  removePanelKeepingOne,
  sanitizePanels,
  setPanelRect,
  workspaceIdOfPanel,
  swapPanelRects,
  worktreePathsOf,
} from "../canvas/panels";
import { beep } from "../util/beep";
import { mergeNewShells } from "./shellList";
import { getLang, t } from "../i18n/i18n";
import {
  agentUsesAccounts,
  clearAccountRefs,
  countLiveOnAccount,
  effectiveAccount,
  isManagedAccount,
  managedAccountRoot,
  normalizeColor,
  panesNeedingAccountRestart,
  paneAccountChoices,
  ACCOUNT_NONE,
  setAccountsList,
  toBadge,
  type AccountBadge,
} from "../accounts/accountModel";
import { onAutoContinueChange } from "../autocontinue/model";
import { promptWorktreeBranch, removeWorktreeFlow, type LivePane } from "../git/worktreeFlow";
import { askChoice, askConfirm, askText, dismissDialog } from "../ui/Dialog";
import { askFanout, type FanoutRequest } from "../fanout/FanoutDialog";
import { openFanoutCompare, showFanoutNotice } from "../fanout/FanoutCompare";
import { reviewChangesAt } from "../diff/reviewFocused";
import { laneBranches, newRunId } from "../fanout/lanes";
import { fanoutCell, fanoutPanels } from "../fanout/layout";
import { laneAgents, laneSpec, plainAgentCommand } from "../fanout/plan";
import { fill, gitErrorText } from "../git/worktreeFlow";
import { isWslExecutable, shellFamilyFromExecutable, type ShellFamily } from "../terminal/shellQuote";
import { sendRemoteAttachments } from "../terminal/paste";
import { showContextMenu, type ContextMenuEntry } from "../menu/ContextMenu";
import { openNewPanelMenu } from "./newPanel";
import {
  cleanCategory,
  drop as dropInList,
  moveCategory as moveCategoryInList,
  normalize as normalizeSections,
  put as putInList,
  removeCategory as removeCategoryInList,
  moveToSectionEnd,
  renameCategory as renameCategoryInList,
  visible as visibleWorkspaces,
  visibleCount,
  type DropTarget,
} from "./sections";
import {
  newlyWaitingPanes,
  noLongerWaitingPanes,
  paneLabel,
  workspaceIdOfPane,
} from "./agentTree";
import {
  buildInbox,
  nextAttention,
  ReadHistory,
  type InboxCandidate,
  type InboxItem,
  type ReadItem,
} from "./inbox";
import { pickActivePaneId } from "./activePane";
import { announce } from "../a11y/announcer";
import { statusAnnouncements } from "../a11y/statusAnnouncements";
import { viewerAction, viewerKey, viewerKeyIsOf } from "./viewerTab";
import { formatWorkspaceLabel, workspaceIdAtPosition, workspacePosition } from "./workspaceLabel";
import type { PaneStatus } from "../terminal/paneStatus";
import { ClosedPaneStack, PENDING_KEY, parsePending } from "./closedPanes";
import { agentDisplayName, joinAgentNames, liveAgentNames } from "./closeConfirm";
import { askSwitchAccount } from "../accounts/switchDialog";
import {
  handoffNote,
  quotaAlert,
  quotaPollDue,
  QuotaWarner,
  switchCandidates,
  type QuotaAlert,
  type QuotaWarning,
} from "../accounts/quotaModel";
import { openTokenDock } from "../sidepanel/SidePanel";
import { setQuotaMarks, setQuotaSwitchHandler, type QuotaMark } from "../accounts/quotaMarks";
import { buildQuotaInbox, type QuotaInboxItem } from "./inbox";
import type { ProviderUsage } from "../tokenmonitor/model";
import { shouldFocusAfterSend } from "./backgroundSend";
import { showToast, STICKY_TOAST } from "../ui/Toast";
import type { RemoteHost } from "../remote/remoteOps";
import { escapeManagerPane, type HostLink, type ManagerHost } from "../manager/managerOps";
import { beginStart, beginStop, managerRunState } from "../manager/managerWiring";
import { movedOn, StaleWaiting } from "../remote/staleWaiting";
import { dialogRows, optionDetails } from "../remote/chatDialog";
import { DIALOG_ROWS, DialogDebounce, menuIsPending, screenShowsDialog } from "../remote/dialogState";
import {
  answerNotesSubmit,
  buildPaneList,
  buildTerminalList,
  queuePhase,
  remotePhase,
  type RemoteListInput,
  type StartAgentResult,
} from "../remote/remoteModel";
import { StatusClock } from "../remote/statusClock";
import { MenuIds, agentKey } from "../remote/menuId";
import { buildUsage, USAGE_NOT_READY } from "../remote/usageModel";
import { inputGeneration } from "../remote/inputGen";
import { MAX_QUEUED, PromptQueues, runDelivery, queueSuffix, QUEUE_TICK_MS, type AgentPhase } from "./promptQueue";
import { quotaPollWanted } from "../accounts/quotaModel";
import { BroadcastSwitch, applyZoom, broadcastTargets, broadcastParticipants, type BroadcastPane } from "./broadcast";
import { paintPaneFlags } from "./paneFlags";
import { openQueueDialog } from "./queueDialog";
import { AgentClocks, type AgentClock } from "./agentTiming";
import { paneEvents } from "../canvas/events";
import { mountLinkLayer } from "../canvas/LinkLayer";
import type { LinkLog } from "../canvas/linkLog";
import { wireLinks, type LinkControl } from "../canvas/linkWiring";
import { isSetupTag, SETUP_TAG } from "../canvas/linkTeach";
import { LinkRouter, type LinkView } from "../canvas/linkRouter";
import { LINK_REFUSAL_KEY, linkRefusal, linkTargets, outgoing, patchLink, startBlocker, withLink, withoutLink, withReturnLink, type LinkRefusal } from "../canvas/linkModel";
import { registerPanelMenu } from "../canvas/panelMenu";
import { ArrangeMode } from "../canvas/arrangeMode";
import type { AgentLink, RemoteUsage } from "../types";
import { agyTurnEnded, claudeTurnEnds, codexTurnEnded } from "../canvas/turnEnd";
import { CodexTurnGate } from "../canvas/codexTurns";
import { modelCommand } from "./modelCommand";
import { afterStop, hasDraft, isRestoredPrompt, clearWasSent, noteClearSent, noteStopped, shellPrompt, promptReports } from "../terminal/inputDraft";
import { dialogOnly } from "../fanout/blockingScreen";
import { mergeSubagents } from "./chatSubagents";
import { MODEL_HISTORY_ROWS, withScreenModel } from "./screenModel";
import { applyChatColors, type ChatColorKey, type ChatColors } from "../chat/chatColors";
import { accountRestartCommand, agentCommand, launchableAgents, switchAccountCommand } from "./agentLaunch";
import { handoffStep, type Handoff } from "./handoff";
import { applyAppearance, normalizeAppearance, onAppearanceChange, type Appearance } from "../appearance/appearance";

export type LinkStartResult = "started" | "none" | "busy" | "gone" | "full" | "empty";

export type SendOriginKind = "prompt" | "review" | "commit";
export interface SendOrigin {
  from: Uuid | null;
  kind: SendOriginKind;
}

/// What the top bar's "+" launcher starts in a new panel: a shell, an optional
/// command to type (an agent), and optionally the account to run it under.
export interface PanelLaunch {
  shell: string;
  startupCmd: string | null;
  /// The agent `startupCmd` starts, if it is one.
  agent?: string;
  account?: string;
  /// World point to centre the panel on (the canvas context menu); default the view centre.
  center?: Point;
}

const MAX_WORKSPACES = 9;

/// Whether a panel still has `size`; a fitted terminal's is rounded to cells.
function nearSize(panel: Size, size: Size, font: number): boolean {
  return Math.abs(panel.w - size.w) <= font && Math.abs(panel.h - size.h) <= 2 * font;
}

/// A new workspace's only panel fills the area: remember the size it was given.
function noteFilled(ws: Workspace): void {
  const list = panelList(ws);
  if (list.length === 1) noteGivenPanel(list[0].spec.id, list[0]);
}

/// The canvas area in view, in world units (panel sizes are).
function visibleWorld(canvas: WorkspaceCanvas): Size {
  const area = canvas.areaSize();
  const a = canvas.screenToWorld({ x: 0, y: 0 });
  const b = canvas.screenToWorld({ x: area.w, y: area.h });
  return { w: b.x - a.x, h: b.y - a.y };
}

/// Rows from the bottom in which Claude's "Interrupted" mark is looked for.
const INTERRUPT_ROWS = 20;

/// One prompt on its way into an agent: paste, then Enter.
interface Delivery {
  /// Stop was pressed while it was on its way.
  stopped: boolean;
  /// The agent was already at work when it started: a Stop means that turn too.
  working: boolean;
  /// When its Enter was written; null = not (yet).
  enteredAt: number | null;
  /// The prompt, when a Stop kept it from being sent and nothing of it is left
  /// in the agent's box.
  restored: string | null;
  /// The send itself already pressed the Escape a Stop owes the running turn.
  escaped?: boolean;
  ended: boolean;
  done: Promise<void>;
  end(): void;
}

/// Whether `sent` (or its start) stands from the box's upper rule down: the
/// last rule but one of `rows`, or the only one. History above it is not seen.
function showsInBox(rows: readonly string[], sent: string | null): boolean {
  const squash = (s: string): string => s.replace(/\s+/g, "");
  const needle = squash(sent ?? "").slice(0, 40);
  const rules = rows.flatMap((r, i) => (/^[\s│┃|╰╯╭╮└┘┌┐]*[─━═]{8,}/.test(r) ? [i] : []));
  if (!needle || rules.length === 0) return false;
  const below = rows.slice((rules[rules.length - 2] ?? rules[rules.length - 1]) + 1);
  return below.some((_, i) => squash(below.slice(i).join("")).replace(/^[│┃|]?[❯›>]?/, "").startsWith(needle));
}

/// Whether a poll may start another sleep. With a phone op's deadline it goes
/// by the wall clock (a hidden window's timers tick about once a second); the
/// PC passes none, and the loop's count alone bounds it.
function mayPoll(startedMs: number, deadlineMs: number | undefined): boolean {
  if (deadlineMs === undefined) return true;
  const now = Date.now();
  return now < startedMs + 1500 && deadlineMs - now >= 1200;
}

function newDelivery(): Delivery {
  let finish = (): void => {};
  const d: Delivery = {
    stopped: false,
    working: false,
    enteredAt: null,
    restored: null,
    ended: false,
    done: new Promise<void>((resolve) => (finish = resolve)),
    end: () => {
      d.ended = true;
      finish();
    },
  };
  return d;
}

/// A Stop can clear what was pasted only where one Ctrl+C is known to.
const clearsOnCtrlC = (kind: string | undefined): boolean => kind === "claude" || kind === "codex";

export class WorkspaceManager {
  private config: Config;
  private shells: ShellProfile[];
  private paneCaches = new Map<number, Map<Uuid, Pane>>();
  /// The canvas rendering each workspace's panels (`ws.panels` + `ws.view`),
  /// created with the workspace container. Plan 3 (agent links) reaches them
  /// through `canvasFor` / `onCanvasCreated`.
  private canvases = new Map<number, WorkspaceCanvas>();
  private bannerHeight = 0;

  /// The banner stack above the workspace host changed height: every canvas (shown or
  /// not, so a workspace opened later is already right) keeps its panels on screen.
  /// The config as stored: a canvas translated for a banner row saves its unshifted view.
  private configForSave(): Config {
    return {
      ...this.config,
      workspaces: this.config.workspaces.map((w) => {
        const c = this.canvases.get(w.id);
        return c && w.view ? { ...w, view: c.savedView() } : w;
      }),
    };
  }

  setBannerHeight(h: number): void {
    this.bannerHeight = h;
    for (const c of this.canvases.values()) c.syncBanner(h);
  }
  /// Keyboard move/resize/link of one canvas panel (src/canvas/arrangeMode.ts).
  private readonly arrange = new ArrangeMode({
    canvas: () => this.canvases.get(this.activeId),
    activeWorkspaceId: () => this.activeId,
    persist: () => this.persistDebounced(),
    linkTargets: (from) =>
      (this.canvases.get(this.activeId)?.panelIds() ?? [])
        .filter((id) => id !== from && this.findPaneById(id) instanceof TerminalPane)
        .map((id) => ({ id, title: this.tabLabelFor(id) })),
    createLink: (from, to) => this.createLink(from, to),
    notice: (text) => {
      showToast(text);
      announce(text);
    },
  });
  /// The manager agent's own pane (src/manager), null when none runs.
  private managerPane: Uuid | null = null;
  /// Workspaces being built hidden for the manager, with the build in flight.
  private hiddenHydrations = new HiddenBuilds();
  private canvasCreatedCbs = new Set<(wsId: number, canvas: WorkspaceCanvas) => void>();
  /// Anchor pane id -> the pane id of its viewer editor panel, the editor a
  /// files pane's Enter reuses (spec §3.7). Runtime-only and deliberately not
  /// persisted: after a restart that panel reloads as an ordinary editor pane
  /// on its `file_path`, and the next Enter registers a new viewer.
  private viewerTabs = new Map<string, Uuid>();
  /// Panes whose close is waiting on the unsaved-changes prompt, so a second
  /// Ctrl+Shift+W during the dialog cannot dispose the pane twice.
  private closing = new Set<Uuid>();
  /// Latest `panes:labels` snapshot (pane id → deepest running program).
  private _paneLabels: Record<Uuid, string> = {};
  private workspaceContainers = new Map<number, HTMLElement>();
  private activeId: number;
  // Backing field — DO NOT read/write directly. Go through the
  // `focusedPaneId` accessor below so the `.pane--focused` CSS class stays
  // in sync. We need the explicit class because browser panes' OS-level
  // child webviews own keyboard focus, which means CSS `:focus-within`
  // never activates on the `.pane` DOM element.
  private _focusedPaneId: Uuid | null = null;
  /// The terminal that last had focus: where focus returns when an embedded
  /// browser that held it goes away (see browser/focusHandoff.ts).
  private lastTerminalPaneId: Uuid | null = null;
  private saveTimer: number | null = null;
  private inflightSave: Promise<boolean> | null = null;
  /// A save failed and the user was told; cleared by the next successful save.
  private saveFailureShown = false;
  private savedListener: () => void = () => {};
  private noticeEl: HTMLElement | null = null;
  private noticeTimer: number | null = null;
  /// Cache of workspace containers that have already had their panes spawned
  /// on first visit, so subsequent visits are zero-cost.
  private hydrated = new Set<number>();
  /// Notified whenever the *set* of workspaces changes (add / delete / lazy
  /// creation). The workspace bar registers here to rebuild its tab list.
  private onWorkspacesChangeCb: (() => void) | null = null;
  /// Whether the app window currently has focus. When it's unfocused, every
  /// bell alerts (the user can't be watching any pane).
  private windowFocused = true;
  /// Per-pane derived status (idle/running/done/attention), driven by each
  /// TerminalPane's `PaneStatusMachine`. Backs both the pane's border colour
  /// and the workspace tab's status dot. Browser panes never appear here.
  paneStatus = new Map<Uuid, PaneStatus>();
  /// When each pane entered its current status (ms epoch), for the inbox.
  private statusSince = new Map<Uuid, number>();
  private readonly agentClocks = new AgentClocks();
  /// When each pane entered the status the remote phone is shown (not the
  /// pane's own status above).
  private remoteClock = new StatusClock();
  /// Per pane: the dialog-on-screen state the phone is told, debounced; the
  /// raw screen read (cached for half a second).
  private remoteDialogs = new DialogDebounce();
  /// Panes whose `waiting` the screen has outlived (chat and phone only).
  private staleWaiting = new StaleWaiting();
  private rawDialogs = new Map<Uuid, { at: number; seen: boolean }>();
  /// The backend's last snapshot as it came, and the panes whose Claude the
  /// screen shows stopped by Escape (`interrupted.ts`; seen twice, 1.5 s apart).
  private rawAgents: AgentSnapshot = {};
  private interruptSeen = new DialogDebounce();
  private interrupted = new Set<Uuid>();
  /// Panes whose last chat message was typed but not submitted.
  private chatUnsent = new Set<Uuid>();
  /// A phone's model command left unsent in the box and not clearable: when it
  /// was pasted, or a phone's prompt left the same way. Holds until the box is
  /// empty or the user types on the PC (`modelStuck`).
  private modelUnsent = new Map<Uuid, number>();
  /// Panes with a model command, or a phone / chat prompt, being written:
  /// nothing else may be typed between its paste and its Enter.
  private modelBusy = new Set<Uuid>();
  /// The latest prompt each pane was sent, for a Stop that overtakes it.
  private deliveries = new Map<Uuid, Delivery>();
  /// Per pane, the last queued prompt the agent was given.
  private queueSent = new Map<Uuid, { n: number; text: string }>();
  private promptBusy = new Set<Uuid>();
  /// The installed agents as last detected (the terminal menu cannot wait).
  private chatAgents: DetectedAgent[] | null = null;
  private chatAgentsAt = 0;
  private codexTurns = new CodexTurnGate({
    statusOf: (id) => this.paneStatus.get(id),
    delayedEnd: (id) =>
      paneEvents.emit({ kind: "agent-turn-ended", paneId: id, agent: "codex", at: Date.now() }),
  });
  /// The remote publisher's direct triggers: a pane status change and the
  /// backend's scan heartbeat. Called synchronously, never through
  /// `requestAnimationFrame` (a hidden window does not run those).
  private remoteWake = new Set<() => void>();
  private readHistoryLog = new ReadHistory();
  private inboxListeners = new Set<() => void>();
  private inboxFrame: number | null = null;
  /// Notified with the owning workspace id whenever a pane's status changes,
  /// so the workspace bar can re-colour that workspace's tab dot.
  onPaneStatusChange?: (workspaceId: number) => void;
  /// Notified when the default shell changes, so whichever of the two UIs
  /// (toolbar picker / Settings) didn't make the change can follow along.
  onDefaultShellChange?: (name: string) => void;
  /// Fired after `setFontSize` so an open Settings panel can follow along.
  onFontSizeChange?: (px: number) => void;
  /// Latest agent-tree snapshot from the backend (pane id → agents).
  private _agents: AgentSnapshot = {};
  /// The remote server's menu ids, once `remoteHost()` made them.
  private remoteMenus: MenuIds | null = null;
  /// The one `RemoteHost`, shared by the phone and the chat view.
  private remoteHostMemo: RemoteHost | null = null;
  /// Chat view (experimental): which panes saw their agent's screen clear, and
  /// what each pane's toggle shows ("on" / "off"; absent = no toggle).
  private chatLatch = new ChatReadyLatch();
  private chatLeads = new LeadGrace();
  private chatStates = new Map<Uuid, "on" | "off">();
  /// When the agent list was last confirmed current: a snapshot arrived or the
  /// backend's process scan finished (ms). The fan-out gate trusts a lead only
  /// if this is newer than the pane's last output.
  private agentSnapshotAt = 0;
  /// Recently closed panes, reopenable until their grace period ends. Their
  /// scrollback file and agent session are deleted only when an entry leaves
  /// this stack (see `forgetClosed`).
  private closedStack = new ClosedPaneStack();
  private closedTimer: number | undefined;
  /// Prompts lined up per pane for its agent (runtime-only, see promptQueue.ts)
  /// and the views of them that want to repaint (the open dialog).
  private promptQueues = new PromptQueues();
  private queueListeners = new Set<() => void>();
  /// Broadcast input per workspace (runtime-only: always off after a restart).
  private broadcast = new BroadcastSwitch();
  private broadcastListeners = new Set<() => void>();
  /// Panes a fan-out marked as waiting because a dialog blocks them.
  private fanoutBlocked = new Set<Uuid>();
  /// Tree listeners (the workspace panel), fired when agents change or any
  /// layout/pane metadata changes. A set so other views can subscribe too.
  private treeListeners = new Set<() => void>();
  /// Quota-aware account switching: the latest per-account quota cards, the
  /// panes whose running account is near / at its limit, and hand-off notes
  /// waiting for the restarted agent (runtime-only).
  private quotaProviders: readonly ProviderUsage[] = [];
  private quotaAlerts = new Map<Uuid, QuotaAlert & { kind: string }>();
  private quotaTimer: ReturnType<typeof setInterval> | null = null;
  private quotaReadAt = -Infinity;
  /// The last read that succeeded (when it began and ended, epoch ms), and the
  /// one in flight.
  private quotaData: { providers: readonly ProviderUsage[]; startedMs: number; atMs: number } | null = null;
  private quotaReading: { startedMs: number; done: Promise<boolean> } | null = null;
  private quotaWarner = new QuotaWarner();
  private handoffs = new Map<Uuid, Handoff>();
  /// Re-pumps the prompt queues and hand-offs while any exist (a refused
  /// delivery or the re-arm has no other trigger).
  private queueTimer: ReturnType<typeof setInterval> | null = null;
  /// Notified when the pane the user works in may have changed: focus moved
  /// to another pane, or a workspace switch. No payload; read
  /// `activePaneId()`. The file dock subscribes.
  private activePaneListeners = new Set<() => void>();
  /// Agent links: router + pane-event wiring, and who watches link changes.
  private linkCtl: LinkControl;
  private linkListeners = new Set<() => void>();

  constructor(
    private host: HTMLElement,
    config: Config,
    shells: ShellProfile[],
  ) {
    this.config = config;
    this.shells = shells;
    this.linkCtl = wireLinks(
      {
        linksOfPane: (id) => this.linksOfPane(id),
        titleOf: (id) => this.tabLabelFor(id),
        workspaceOf: (id) => this.workspaceOfPane(id),
        enqueueTagged: (id, text, tag) => this.enqueueTagged(id, text, tag),
        dropTaggedPrompts: (pred) => this.dropTaggedPrompts(pred),
        fetchAnswer: (id, since) => canvasApi.lastAnswer(id, since),
        readEnded: (id) => this.pumpQueue(id),
        hasAgent: (id) => !!this._agents[id]?.lead,
        working: (id) => {
          const phase = this.queuePhaseOf(id);
          return phase === "working" || phase === "waiting";
        },
      },
      paneEvents,
    );
    this.linkCtl.router.onChange(() => this.fireLinksChange());
    this.onCanvasCreated((wsId, canvas) => {
      const off = mountLinkLayer(canvas, wsId, this);
      canvas.onDispose(off);
    });
    registerPanelMenu((id) => {
      if (!(this.findPaneById(id) instanceof TerminalPane)) return [];
      const blocker = this.linkStartBlocker(id);
      return [
        { label: t("links.linkTo"), submenu: this.linkToEntries(id) },
        {
          label: t("links.start"),
          disabled: blocker !== null,
          ...(blocker ? { title: t(blocker === "no-link" ? "links.startNoLink" : "links.startNoAgent") } : {}),
          onSelect: () => void this.startLinkConversation(id),
        },
        { label: t("links.stopAll"), onSelect: () => this.stopAllLinks() },
      ];
    });
    setAccountsList(config.accounts ?? []);
    // The AUTO badge (and its answer log) lives in the title row.
    onAutoContinueChange(() => this.refreshAccountTitles());
    // The list is kept in display order (sections.ts), so settle it once
    // before anything renders; the active workspace is never an archived one.
    this.normalizeInPlace();
    this.activeId = config.active_workspace;
    if (this.config.workspaces.find((w) => w.id === this.activeId)?.archived) {
      const first = visibleWorkspaces(this.config.workspaces)[0] ?? this.config.workspaces[0];
      this.activeId = first.id;
      if (first.archived) this.applyList(putInList(this.config.workspaces, first.id, { archived: false }));
      this.config.active_workspace = first.id;
    }
    this.orderShellsByDefault();
    this.sweepClosedLeftovers();
    setQuotaSwitchHandler((paneId) => void this.switchAccountFor(paneId));
    this.syncQuotaWatch();
  }

  /// Ids of closed panes whose files may still be on disk, persisted so a
  /// quit (or crash) during the grace period cannot strand them: the next
  /// start deletes whatever the last run left in this list. Reopen does not
  /// survive a restart, which is the price of never leaking a file.
  private writePending(): void {
    try {
      localStorage.setItem(PENDING_KEY, JSON.stringify(this.closedStack.ids));
    } catch {
      /* localStorage unavailable: the files wait for the backend's own sweep */
    }
  }

  private sweepClosedLeftovers(): void {
    let left: Uuid[] = [];
    try {
      left = parsePending(localStorage.getItem(PENDING_KEY));
      localStorage.removeItem(PENDING_KEY);
    } catch {
      return;
    }
    // A pane still in the loaded layout was closed but the layout save never
    // landed (a crash in the debounce window): it is alive, keep its files.
    const live = new Set<Uuid>();
    for (const ws of this.config.workspaces) for (const p of panelSpecs(ws)) live.add(p.id);
    for (const id of left) if (!live.has(id)) this.deleteClosedFiles(id);
  }

  private deleteClosedFiles(id: Uuid): void {
    void api.deleteScrollback(id).catch(() => {});
    void api.clearAgentSession(id).catch(() => {});
  }

  /// Delete the files of entries that left the stack, and re-arm the expiry
  /// timer for the next one.
  private forgetClosed(gone: { spec: PaneSpec }[]): void {
    for (const e of gone) this.deleteClosedFiles(e.spec.id);
    this.writePending();
    window.clearTimeout(this.closedTimer);
    this.closedTimer = undefined;
    const next = this.closedStack.nextExpiry();
    if (next !== null) {
      this.closedTimer = window.setTimeout(
        () => this.forgetClosed(this.closedStack.expire(Date.now())),
        Math.max(1000, next - Date.now() + 100),
      );
    }
  }

  /// Active pane within the active workspace. Setting this toggles the
  /// `.pane--focused` CSS class on the matching `.pane` element so browser
  /// panes (whose OS-level child webview owns keyboard focus, defeating
  /// `:focus-within`) still show the focus border.
  private get focusedPaneId(): Uuid | null {
    return this._focusedPaneId;
  }

  private set focusedPaneId(id: Uuid | null) {
    if (this._focusedPaneId === id) return;
    if (this._focusedPaneId !== null) {
      // Tell the outgoing pane it lost focus so its status machine can clear
      // a pending done/attention flag on refocus-elsewhere. Only TerminalPane
      // implements blur()/status — browser panes don't track a status.
      const prev = this.findPaneById(this._focusedPaneId);
      if (prev instanceof TerminalPane) prev.blur();
      this.host
        .querySelector<HTMLElement>(`.pane[data-pane-id="${this._focusedPaneId}"]`)
        ?.classList.remove("pane--focused");
    }
    this._focusedPaneId = id;
    if (id !== null && this.findPaneById(id) instanceof TerminalPane) {
      this.lastTerminalPaneId = id;
    }
    if (id !== null) {
      const el = this.host.querySelector<HTMLElement>(
        `.pane[data-pane-id="${id}"]`,
      );
      el?.classList.add("pane--focused");
    }
    this.notifyActivePaneChange();
  }

  get allShells(): ShellProfile[] {
    return this.shells;
  }

  /// Called after `refreshShells` adopted newly installed shells.
  onShellsChange: (() => void) | null = null;
  private shellRefresh: Promise<boolean> | null = null;

  /// Re-read the shell list from the backend (`load_bootstrap`, which only
  /// reads once a list is cached; it never re-detects) and adopt shells the
  /// startup rescan added. Resolves to whether the list grew. Failures are
  /// swallowed: the list just stays as it was.
  refreshShells(): Promise<boolean> {
    if (this.shellRefresh) return this.shellRefresh;
    const p = api
      .loadBootstrap()
      .then((b) => {
        const next = mergeNewShells(this.shells, b.shells);
        if (next === this.shells) return false;
        this.shells = next;
        this.onShellsChange?.();
        return true;
      })
      .catch(() => false)
      .finally(() => {
        this.shellRefresh = null;
      });
    this.shellRefresh = p;
    return p;
  }

  get active(): Workspace {
    return (
      this.config.workspaces.find((w) => w.id === this.activeId) ??
      this.config.workspaces[0]
    );
  }

  get activeIdValue(): number {
    return this.activeId;
  }

  get workspaces(): Workspace[] {
    return this.config.workspaces;
  }

  /// 1-based position of workspace `id` in display order (0 if unknown). This
  /// is the number shown in the panel and typed with Ctrl+Alt+N.
  /// A workspace as the sidebar names it.
  workspaceLabel(id: number): string {
    const name = this.config.workspaces.find((w) => w.id === id)?.name ?? null;
    return formatWorkspaceLabel(id, name, this.workspacePosition(id));
  }

  workspacePosition(id: number): number {
    return workspacePosition(this.config.workspaces, id);
  }

  /// Switch to the workspace at 1-based display `position`; no-op if out of range.
  async activateByPosition(position: number): Promise<void> {
    const id = workspaceIdAtPosition(this.config.workspaces, position);
    if (id !== null) await this.activate(id);
  }

  /// Mount the initial workspace and pre-create empty containers for the
  /// others. Panes are lazily spawned when a workspace is first activated.
  async start(): Promise<void> {
    // Layouts saved before the canvas become panels once, laid into the host's
    // current size (`root` is never rewritten afterwards).
    const area = measureArea(this.host);
    let migrated = false;
    for (const ws of this.config.workspaces) {
      if (migrateWorkspace(ws, area)) {
        migrated = true;
        noteFilled(ws);
      }
      if (sanitizePanels(ws)) migrated = true;
    }
    // The old notes overlay's text becomes memo panels, once; its localStorage
    // entries go only after the config holding the memos was saved.
    const legacyStore = browserLegacyStore();
    const legacyKeys = legacyStore ? importLegacyNotes(this.config.workspaces, legacyStore) : [];
    if (legacyKeys.length > 0) migrated = true;
    for (const ws of this.config.workspaces) this.mountWorkspace(ws);
    if (migrated) this.persistDebounced();
    if (this.chatEnabled) this.refreshChatAgents();
    applyChatColors(this.config);
    // Readability is per theme, so again on every switch.
    onAppearanceChange(() => applyChatColors(this.config));
    if (legacyStore && legacyKeys.length > 0) {
      void this.flush().then((ok) => {
        if (ok) removeLegacyKeys(legacyStore, legacyKeys);
      });
    }

    // Authoritative focus tracking. We listen at the host (workspace area)
    // level instead of relying on per-pane handlers because xterm.js mounts
    // a hidden helper textarea + canvases as descendants of `.pane`, and
    // `focus` does not bubble — so a `focus` listener directly on `.pane`
    // never fires when xterm steals input focus into its own elements.
    //
    // Two signals, both at host level so they can't be defeated by a
    // descendant calling `stopPropagation()`:
    //
    //   1. `focusin` — bubbles, fires for any descendant focus. Catches the
    //      xterm textarea focus path naturally.
    //   2. `pointerdown` in the **capture** phase — runs before xterm.js
    //      gets a chance to handle the click. We use this to *forcefully*
    //      call `pane.focus()` on the clicked `.pane`, which guarantees
    //      both DOM focus and `term.focus()` even if xterm later rearranges
    //      things underneath us.
    const handlePaneActivation = (target: EventTarget | null, forceFocus: boolean) => {
      const el = target as HTMLElement | null;
      if (!el) return;
      const paneEl = el.closest<HTMLElement>(".pane[data-pane-id]");
      const id = paneEl?.dataset.paneId;
      if (!id) return;
      this.focusedPaneId = id;
      if (forceFocus) {
        // Don't steal focus from text inputs inside panes (browser URL bar,
        // search bar, hotkey modal inputs) or from the chat view. Buttons are
        // fine — the click handler runs regardless and terminals should regain
        // focus.
        if (!pressFocusesPane(el)) return;
        const cache = this.paneCaches.get(this.activeId);
        const pane = cache?.get(id);
        if (pane) pane.focus();
      }
    };
    this.host.addEventListener("focusin", (ev) => handlePaneActivation(ev.target, false));
    this.host.addEventListener(
      "pointerdown",
      (ev) => handlePaneActivation(ev.target, true),
      true, // capture phase: run before xterm.js's own handlers
    );

    // Track window focus so bell alerts can be suppressed only when the user is
    // actually looking at the completing pane.
    this.windowFocused = document.hasFocus();
    window.addEventListener("focus", () => {
      this.windowFocused = true;
    });
    window.addEventListener("blur", () => {
      this.windowFocused = false;
    });

    // Clicks on an embedded child webview (EmbeddedBrowserPane) bypass the
    // main webview's DOM entirely. The child's initialization_script (see
    // embedded_browser.rs) catches its own `pointerdown` / `focus` and
    // invokes `child_webview_focused` with its pane id; Rust re-emits
    // `ymux:child-focused`, which we listen for here. The id comes from
    // the clicked pane itself — no cursor mapping involved, reliable with
    // any number of browser panes. The child gets no capability at all:
    // Tauri injects `invoke` regardless, and Rust's `guard_embedded_child`
    // only lets a live `eb-<uuid>` webview report its *own* pane id.
    void tauriListen<string>("ymux:child-focused", (ev) => {
      const id = ev.payload;
      if (!id) return;
      const spec = this.getPaneSpec(id);
      if (!spec) return;
      if (
        spec.pane_kind === "embedded_browser" ||
        spec.pane_kind === "native_browser" ||
        spec.pane_kind === "browser"
      ) {
        this.focusedPaneId = id;
        noteChildFocused(id);
      }
    }).catch((e) => console.warn("listen ymux:child-focused failed:", e));
    watchMainFocus();
    setRefocus(() => {
      const id = this.lastTerminalPaneId;
      if (id) this.paneCaches.get(this.activeId)?.get(id)?.focus();
    });

    await this.activate(this.activeId);
    void this.sweepOrphanDrafts();
  }

  /// The container and canvas of one workspace (hidden until activated).
  private mountWorkspace(ws: Workspace): void {
    const el = document.createElement("div");
    el.className = "workspace";
    el.dataset.workspaceId = String(ws.id);
    el.style.display = "none";
    el.style.flex = "1 1 auto";
    this.host.appendChild(el);
    this.workspaceContainers.set(ws.id, el);
    this.paneCaches.set(ws.id, new Map());
    const canvas = new WorkspaceCanvas(el, ws, this.canvasHost(ws.id));
    this.canvases.set(ws.id, canvas);
    canvas.syncBanner(this.bannerHeight);
    for (const cb of [...this.canvasCreatedCbs]) cb(ws.id, canvas);
  }

  private canvasHost(wsId: number): CanvasHost {
    return {
      paneOf: (id) => this.paneCaches.get(wsId)?.get(id),
      titleOf: (id) => this.tabLabelFor(id) + queueSuffix(this.promptQueues.count(id)),
      cardInfo: (id) => {
        const lead = this._agents[id]?.lead ?? null;
        // This canvas's own workspace first: the minimap asks per panel, per frame.
        const own = this.config.workspaces.find((w) => w.id === wsId);
        const spec = (own ? findPanelSpec(own, id) : null) ?? this.getPaneSpec(id);
        return {
          kind: lead?.kind ?? spec?.pane_kind ?? "terminal",
          status: lead?.status ?? this.paneStatus.get(id) ?? "idle",
          cwd: spec?.cwd ?? spec?.file_path ?? "",
        };
      },
      baseFontPx: () => this.fontSize,
      persist: () => this.persistDebounced(),
      persistView: () => this.scheduleSave(),
      onFocusPanel: (id) => {
        this.focusedPaneId = id;
      },
      onClosePanel: (id) => void this.closePane(id),
      onToggleFullscreen: (id) => {
        this.focusedPaneId = id;
        this.toggleFullscreenFocused();
      },
      onPanelContextMenu: (id, ev) => this.showPanelFrameMenu(id, ev),
      chatToggle: (id) => this.chatToggle(id),
      onToggleChat: (id) => this.toggleChatView(id),
      minimapEnabled: () => this.config.canvas_minimap !== false,
      setMinimapEnabled: (on) => this.setCanvasMinimap(on),
      canvasSettings: () => this.config,
      defaultLayoutMode: () => this.config.default_layout_mode ?? "",
      focusedId: () => this.activePaneId(),
      addMemo: (at) => void this.addMemo(wsId, { center: at }),
      // The same list as the top bar's "+" and the palette (`newPanel.ts`).
      onCanvasContextMenu: (world, ev) =>
        void openNewPanelMenu(this, { x: ev.clientX, y: ev.clientY, center: world }),
    };
  }

  /// The canvas of workspace `wsId` (plan 3: agent links).
  canvasFor(wsId: number): WorkspaceCanvas | undefined {
    return this.canvases.get(wsId);
  }

  /// `cb` runs for every canvas that exists now and for each created later.
  onCanvasCreated(cb: (wsId: number, canvas: WorkspaceCanvas) => void): () => void {
    this.canvasCreatedCbs.add(cb);
    for (const [id, canvas] of [...this.canvases]) cb(id, canvas);
    return () => void this.canvasCreatedCbs.delete(cb);
  }

  /// Switch to workspace `id`, creating it lazily if it doesn't exist yet.
  /// There is no upper bound — `Ctrl+Alt+1..9` cover the first nine (by
  /// position, see `activateByPosition`), the toolbar `+` button reaches the
  /// rest. A new workspace is appended, so its position is count + 1.
  async activate(id: number, seedPanels?: CanvasPanel[]): Promise<void> {
    if (id < 1) return;
    if (id !== this.activeId) this.arrange.end("workspace");
    let created = false;
    // The active workspace is never archived: opening one restores it.
    let restored = false;
    if (this.config.workspaces.find((w) => w.id === id)?.archived) {
      restored = this.applyList(putInList(this.config.workspaces, id, { archived: false }));
    }
    if (!this.workspaceContainers.has(id)) {
      created = true;
      // New workspace on demand: seed an empty pane with the default shell.
      const defaultShell = this.shells[0]?.name ?? "";
      const ws: Workspace = {
        id,
        name: `workspace-${id}`,
        // `paneNode(newPane(...))`, not a hand-written literal, so a new
        // PaneSpec field can't be missed here (CLAUDE.md rule 2). The root is
        // only the seed the migration lays out; the panels are the truth.
        root: paneNode(seedPanels?.[0]?.spec ?? newPane(defaultShell)),
        panels: seedPanels ?? [],
      };
      this.config.workspaces.push(ws);
      this.normalizeInPlace();
      if (panelList(ws).length === 0 && migrateWorkspace(ws, measureArea(this.host))) noteFilled(ws);
      this.mountWorkspace(ws);
    }

    // Hide current.
    const current = this.workspaceContainers.get(this.activeId);
    if (current) current.style.display = "none";

    this.activeId = id;
    this.emitBroadcast();
    this.config.active_workspace = id;
    // Before hydration, which can take seconds: the panel must show it now.
    if (restored) this.onWorkspacesChangeCb?.();

    const next = this.workspaceContainers.get(id)!;
    next.style.display = "flex";

    const ws = this.active;

    if (!this.hydrated.has(id)) {
      this.hydrated.add(id);
      await this.hydrateWorkspace(ws);
    } else {
      this.renderWorkspace(ws);
    }

    // Re-fit everything now that the container is visible.
    this.canvases.get(id)?.refitAll();
    const cache = this.paneCaches.get(id)!;

    // Move keyboard focus into the workspace now showing, so typing works
    // right after a keyboard switch. Skipped when a pane there already has it.
    const activePane = this.activePaneId();
    if (activePane && this.activeId === id) cache.get(activePane)?.focus();

    // A workspace switch changes the active pane even when the focused id
    // (still pointing into the old workspace) does not.
    this.notifyActivePaneChange();
    void api.setActiveWorkspace(id).catch(() => {});
    if (created) this.onWorkspacesChangeCb?.();
    this.persistDebounced();
  }

  /// Register a callback fired whenever the set of workspaces changes. Used by
  /// the workspace bar to rebuild its tab list.
  onWorkspacesChange(cb: () => void): void {
    this.onWorkspacesChangeCb = cb;
  }

  /// Put the list into display order (sections.ts) in place — the `workspaces`
  /// getter hands out this live array and the workspace objects keep identity.
  private normalizeInPlace(): void {
    const list = this.config.workspaces;
    const next = normalizeSections(list);
    if (next.some((w, i) => w !== list[i])) list.splice(0, list.length, ...next);
  }

  /// Adopt the result of a pure sections.ts operation (a list of copies) onto
  /// the live workspace objects, in its order. False when it was null.
  private applyList(next: Workspace[] | null): boolean {
    if (!next) return false;
    const byId = new Map(this.config.workspaces.map((w) => [w.id, w]));
    const out: Workspace[] = [];
    for (const n of next) {
      const o = byId.get(n.id);
      if (!o) continue;
      if ((o.category ?? "") !== (n.category ?? "")) o.category = n.category ?? "";
      if (!!o.favorite !== !!n.favorite) o.favorite = !!n.favorite;
      if (!!o.archived !== !!n.archived) o.archived = !!n.archived;
      out.push(o);
    }
    this.config.workspaces.splice(0, this.config.workspaces.length, ...out);
    return true;
  }

  /// Tell the panel and save, after a real change to the list.
  private listChanged(): void {
    this.onWorkspacesChangeCb?.();
    this.persistDebounced();
  }

  /// Star / unstar. An unstarred workspace returns to its category.
  toggleFavorite(id: number): boolean {
    const w = this.config.workspaces.find((x) => x.id === id);
    if (!w || w.archived) return false;
    const done = this.applyList(putInList(this.config.workspaces, id, { favorite: !w.favorite }));
    if (done) this.listChanged();
    return done;
  }

  /// Per-workspace switch: resume the agents the panes held when the workspace
  /// is first opened. Off, the panes open a plain shell (saved sessions stay).
  setAutoResume(id: number, on: boolean): boolean {
    const w = this.config.workspaces.find((x) => x.id === id);
    if (!w || shouldResume(w) === on) return false;
    w.auto_resume = on;
    this.listChanged();
    return true;
  }

  /// Set a workspace's category ("" = none). On a favourite it only changes
  /// where it goes when unstarred.
  setCategory(id: number, name: string): boolean {
    const done = this.applyList(
      putInList(this.config.workspaces, id, { category: cleanCategory(name) }),
    );
    if (done) this.listChanged();
    return done;
  }

  /// Drag-and-drop: move `id` into `target`, before workspace `beforeId` when
  /// that sits in the target section. False for a drop that changes nothing.
  dropWorkspace(id: number, target: DropTarget, beforeId: number | null): boolean {
    const done = this.applyList(dropInList(this.config.workspaces, id, target, beforeId));
    if (done) this.listChanged();
    return done;
  }

  moveCategory(name: string, dir: -1 | 1): boolean {
    const done = this.applyList(moveCategoryInList(this.config.workspaces, name, dir));
    if (done) this.listChanged();
    return done;
  }

  renameCategory(from: string, to: string): boolean {
    const done = this.applyList(renameCategoryInList(this.config.workspaces, from, to));
    if (done) this.listChanged();
    return done;
  }

  removeCategory(name: string): boolean {
    const done = this.applyList(removeCategoryInList(this.config.workspaces, name));
    if (done) this.listChanged();
    return done;
  }

  /// Hide workspace `id` in the archive. Nothing is disposed: its panes and
  /// agents keep running. Refused for the last visible workspace. Archiving the
  /// active one first switches to a visible neighbour.
  async archiveWorkspace(id: number): Promise<boolean> {
    const list = this.config.workspaces;
    const target = list.find((w) => w.id === id);
    if (!target || target.archived || visibleCount(list) <= 1) return false;
    if (this.activeId === id) {
      const vis = visibleWorkspaces(list);
      const at = vis.findIndex((w) => w.id === id);
      const neighbour = vis[at + 1] ?? vis[at - 1];
      await this.activate(neighbour.id);
      // Re-resolved after the await: the list may have changed meanwhile.
      const now = this.config.workspaces.find((w) => w.id === id);
      if (!now || now.archived || this.activeId === id || visibleCount(this.config.workspaces) <= 1) return false;
    }
    this.broadcast.off(id);
    const done = this.applyList(putInList(this.config.workspaces, id, { archived: true }));
    // An archived workspace is a finished project: it must not start agents
    // when reopened. Restoring it does NOT turn this back on (the user may
    // re-enable it from the workspace menu).
    if (done) {
      // Looked up again: applyList may have replaced the workspace object.
      const archived = this.config.workspaces.find((w) => w.id === id);
      if (archived) archived.auto_resume = false;
      this.listChanged();
    }
    return done;
  }

  /// Bring an archived workspace back to its category. Does not switch to it.
  restoreWorkspace(id: number): boolean {
    const done = this.applyList(putInList(this.config.workspaces, id, { archived: false }));
    if (done) this.listChanged();
    return done;
  }

  /// Lowest unused positive workspace id, so the bar numbering stays compact
  /// (e.g. with {1,3} present the next add reuses 2).
  private lowestFreeId(): number {
    const used = new Set(this.config.workspaces.map((w) => w.id));
    let id = 1;
    while (used.has(id)) id += 1;
    return id;
  }

  /// Create a new workspace at the lowest free id, seeded with one default
  /// terminal pane, and switch to it. Returns the new id.
  async addWorkspace(): Promise<number> {
    const id = this.lowestFreeId();
    await this.activate(id); // lazily creates the workspace + container
    return id;
  }

  /// The only visible workspace: it can be neither deleted nor archived (an
  /// archived one can always be deleted).
  private isLastVisible(ws: Workspace): boolean {
    return !ws.archived && visibleCount(this.config.workspaces) <= 1;
  }

  /// Delete workspace `id`, disposing its panes (killing their PTYs). Refuses
  /// to delete the last remaining workspace. If the deleted workspace was
  /// active, switches to the first remaining one.
  async deleteWorkspace(id: number): Promise<void> {
    const target = this.config.workspaces.find((w) => w.id === id);
    if (!target || this.isLastVisible(target)) return;
    // One confirm for the whole workspace when any of its panes runs an agent.
    const running = liveAgentNames(this._agents, panelSpecs(target).map((p) => p.id));
    if (
      running.length &&
      !(await askConfirm(
        fill(t("workspace.deleteAgents"), { agents: joinAgentNames(running) }),
        t("workspace.deleteAgentsOk"),
      ))
    ) {
      return;
    }
    // The close guard (spec §3.5): one prompt listing every unsaved editor
    // in the workspace. Asked before anything is torn down.
    const editors = [...(this.paneCaches.get(id)?.values() ?? [])].filter(
      (p): p is EditorPane => p instanceof EditorPane,
    );
    // A workspace never opened this session has no live panes, but its
    // editor panes can still have drafts on disk: list them too, and delete
    // them only once the user has said to.
    const cold = this.hydrated.has(id) ? [] : await this.coldDrafts(id);
    if (!(await this.confirmCloseEditors(editors, cold.map((c) => c.entry)))) return;
    await Promise.all(cold.map((c) => api.deleteEditorDraft(c.paneId).catch(() => {})));
    // Re-resolved after the await: the list may have changed meanwhile.
    const idx = this.config.workspaces.findIndex((w) => w.id === id);
    if (idx < 0 || this.isLastVisible(this.config.workspaces[idx])) return;

    // Capture before the workspace is spliced out below — once it's gone,
    // its layout tree (and every pane's worktree_path) is gone with it.
    const wtPaths = worktreePathsOf(this.config.workspaces[idx]);
    const specIds = panelSpecs(this.config.workspaces[idx]).map((p) => p.id);

    this.broadcast.off(id);
    const cache = this.paneCaches.get(id);
    if (cache) {
      // Permanent: the whole workspace is being deleted, so any persisted
      // scrollback for its panes has no future mount to restore into.
      for (const pane of cache.values()) pane.dispose(true);
      for (const paneId of cache.keys()) {
        this.paneStatus.delete(paneId);
        this.forgetInbox(paneId);
      }
    }
    // Panes that were never built (a workspace never opened this session) have
    // no `dispose(true)` to delete their state: do the same by id, or their
    // scrollback files and agent sessions are orphaned.
    for (const paneId of specIds) {
      if (cache?.has(paneId)) continue;
      void api.deleteScrollback(paneId).catch(() => {});
      void api.clearAgentSession(paneId).catch(() => {});
    }
    this.paneCaches.delete(id);
    this.canvases.get(id)?.dispose();
    this.canvases.delete(id);
    this.workspaceContainers.get(id)?.remove();
    this.workspaceContainers.delete(id);
    this.hydrated.delete(id);
    this.config.workspaces.splice(idx, 1);

    if (this.activeId === id) {
      // The active container is gone; activate() skips hiding it (guarded) and
      // shows the neighbour instead.
      await this.activate((visibleWorkspaces(this.config.workspaces)[0] ?? this.config.workspaces[0]).id);
    }
    this.onWorkspacesChangeCb?.();
    this.persistDebounced();

    // The workspace is fully deleted at this point. Offer to remove each
    // pane's git worktree now that dispose(true) has released any OS-level
    // lock on the worktree directories (important on Windows). A removal
    // failure must never be surfaced as a delete failure.
    for (const wtPath of wtPaths) {
      await this.offerWorktreeRemoval(wtPath);
    }
  }

  /// Spawn PTYs for every pane in the workspace. Called exactly once the
  /// first time a workspace is activated in this session.
  private async hydrateWorkspace(ws: Workspace): Promise<void> {
    const specs = panelSpecs(ws);
    const cache = this.paneCaches.get(ws.id)!;
    for (const spec of specs) {
      const pane = this.createPane(spec);
      cache.set(spec.id, pane);
    }
    // Re-render now that panes exist in cache.
    this.renderWorkspace(ws);
    // Spawn shells / load iframes sequentially to avoid hammering the system.
    // A snapshot: a split during hydration adds to the live map and spawns its
    // own pane (and `spawn()` is idempotent in flight anyway).
    for (const pane of [...cache.values()]) {
      try {
        await pane.spawn();
      } catch (e) {
        console.error(`spawn failed`, e);
      }
    }
    if (!this.focusedPaneId && this.activeId === ws.id) {
      const first = readingOrder(ws)[0];
      if (first) cache.get(first.id)?.focus();
    }
  }

  /// Build either a terminal or browser pane based on `spec.pane_kind`. All
  /// focus / hotkey / url change callbacks are wired so the manager can react
  /// to state changes without needing to know the pane subclass.
  private createPane(spec: PaneSpec): Pane {
    if (spec.pane_kind === "token_usage") {
      return new TokenMonitorPane({ id: spec.id, title: spec.title, onFocus: () => { this.focusedPaneId = spec.id; } });
    }
    if (spec.pane_kind === "note") {
      return new NotePane({
        id: spec.id,
        text: spec.note_text ?? "",
        color: spec.note_color ?? "",
        onFocus: () => {
          this.focusedPaneId = spec.id;
        },
        onChange: (text, color) => {
          this.updatePaneSpec(spec.id, (p) => {
            p.note_text = text;
            p.note_color = color;
          });
          this.canvases.get(this.workspaceOfPane(spec.id) ?? -1)?.refreshTitles();
          this.notifyTree();
          this.persistDebounced();
        },
      });
    }
    if (spec.pane_kind === "image") {
      return new ImagePane({
        id: spec.id,
        filePath: spec.file_path ?? "",
        title: spec.title ?? null,
        onFocus: () => {
          this.focusedPaneId = spec.id;
        },
        onPathChange: (path) => {
          this.updatePaneSpec(spec.id, (p) => {
            p.file_path = path;
          });
          this.refreshTabChrome();
        },
        // Too large or not a picture: the OS app, as for any binary file.
        onUnsupported: (path) => void fsApi.openDefault(path).catch(() => {}),
      });
    }
    if (spec.pane_kind === "browser") {
      return new BrowserPane({
        spec,
        onFocus: () => {
          this.focusedPaneId = spec.id;
        },
        onUrlChange: (url) => {
          this.updatePaneSpec(spec.id, (p) => {
            p.url = url;
          });
        },
        onZoomRequested: () => {
          this.focusedPaneId = spec.id;
          this.toggleFullscreenFocused();
        },
      });
    }
    if (spec.pane_kind === "native_browser" || spec.pane_kind === "embedded_browser") {
      return new EmbeddedBrowserPane({
        spec,
        onFocus: () => {
          this.focusedPaneId = spec.id;
        },
        onUrlChange: (url) => {
          this.updatePaneSpec(spec.id, (p) => {
            p.url = url;
            // Navigating away from the preview server ends the panel's tie to
            // its HTML file: a restart must not bring the preview back.
            if (p.preview_path && !isPreviewUrl(url)) p.preview_path = "";
          });
        },
      });
    }
    if (spec.pane_kind === "files") {
      return new FilesPane({
        id: spec.id,
        dir: spec.cwd ?? null,
        title: spec.title ?? null,
        onTitleChange: () => this.canvases.get(this.workspaceOfPane(spec.id) ?? -1)?.refreshTitles(),
        onFocus: () => {
          this.focusedPaneId = spec.id;
        },
        onDirChange: (dir) => {
          this.updatePaneSpec(spec.id, (p) => {
            p.cwd = dir;
          });
          this.refreshTabChrome();
        },
        // The files pane is the focused pane when Enter is pressed, so the
        // viewer panel opens beside the file list (§3.7).
        openFile: (path) => this.openFileInViewerTab(path),
        openImage: (path) => this.openImageViewer(path),
        openHtml: (path) => this.openHtmlPreview(path),
        openTerminal: (dir) => this.splitTerminalAt(spec.id, dir),
      });
    }
    if (spec.pane_kind === "git") {
      return new GitPane({
        id: spec.id,
        dir: spec.cwd ?? null,
        title: spec.title ?? null,
        onTitleChange: () => this.canvases.get(this.workspaceOfPane(spec.id) ?? -1)?.refreshTitles(),
        onFocus: () => {
          this.focusedPaneId = spec.id;
        },
        onDirChange: (dir) => {
          this.updatePaneSpec(spec.id, (p) => {
            p.cwd = dir;
          });
          this.refreshTabChrome();
        },
        onActivePaneChange: (cb) => this.onActivePaneChange(cb),
        // Follow the pane the user works in — but only in this pane's own
        // workspace (a hidden workspace's git pane must not chase the
        // visible one's terminals), and never itself.
        followTarget: () => {
          const id = this.activePaneId();
          if (!id || id === spec.id) return null;
          return this.workspaceOfPane(id) === this.workspaceOfPane(spec.id) ? id : null;
        },
        worktreeBaseDir: () => this.worktreeBaseDir,
        livePanes: () => this.livePanes(),
        openTerminal: (dir) => this.splitTerminalAt(spec.id, dir),
      });
    }
    if (spec.pane_kind === "editor") {
      return new EditorPane({
        id: spec.id,
        filePath: spec.file_path ?? "",
        title: spec.title ?? null,
        fontSize: this.fontSize,
        onFocus: () => {
          this.focusedPaneId = spec.id;
        },
        onPathChange: (path) => {
          this.updatePaneSpec(spec.id, (p) => {
            p.file_path = path;
          });
          this.refreshTabChrome();
        },
        onDirtyChange: () => {
          this.refreshTabChrome();
          this.notifyTree();
        },
        onSaved: (path) => void this.reloadPreviewsOf(path),
      });
    }
    const resolvedShell = this.resolveShell(spec.shell);
    const finalSpec: PaneSpec = { ...spec, shell: resolvedShell };
    return new TerminalPane({
      spec: finalSpec,
      shellExecutable: this.shells.find((s) => s.name === resolvedShell)?.executable,
      fontSize: this.fontSize,
      onFocus: () => {
        this.focusedPaneId = spec.id;
      },
      // Badge only: the full account badge also asks the pane `isAccountPending()`,
      // which calls back into this callback -- infinite recursion.
      accountBadge: () => this.accountBadgeOnly(spec.id),
      spawnAccounts: () => ({
        account: this.getPaneSpec(spec.id)?.account ?? spec.account ?? "",
        workspaceAccount: this.workspaceAccountOfPane(spec.id),
      }),
      autoResume: () => shouldResume(this.config.workspaces.find((w) => w.id === workspaceIdOfPane(this.config.workspaces, spec.id))),
      hiddenHydrate: () => {
        const w = workspaceIdOfPanel(this.config.workspaces, spec.id);
        return w !== null && this.hiddenHydrations.has(w);
      },
      beforeSpawn: () => this.flushPendingSave(),
      onAccountChange: (account) => this.choosePaneAccount(spec.id, account),
      onAttention: (msg) => this.handleAttention(spec.id, msg),
      openInViewer: (path) => this.openFileInViewerTab(path, spec.id),
      createChatView: async () => {
        const { createChatView } = await import("../chat/ChatView");
        return createChatView(spec.id, this.chatHostFor(spec.id));
      },
      isVisible: () => this.isPaneVisible(spec.id),
      onContextMenu: (ev) => this.showPaneContextMenu(spec.id, ev),
      onRestart: () => this.linkCtl.teacher.restarted(spec.id),
      onUserInput: (data) => {
        this.forBroadcastTargets(spec.id, (p) => p.mirrorInput(data));
        // Answering the agent's own permission prompt or menu is not a takeover.
        if (!this.answeringPrompt(spec.id)) {
          paneEvents.emit({ kind: "user-input", paneId: spec.id, at: Date.now(), submit: data.includes("\r") });
        }
      },
      onUserPaste: (text) => {
        this.forBroadcastTargets(spec.id, (p) => p.mirrorPaste(text));
        paneEvents.emit({ kind: "user-input", paneId: spec.id, at: Date.now(), submit: false });
      },
      onUserAction: () => {
        // Same rule as typed keys: answering the agent's own prompt is not a takeover.
        if (!this.answeringPrompt(spec.id)) this.emitUserInput(spec.id);
      },
      persistScrollback: () => this.persistScrollback,
      bottomAnchor: () => this.bottomAnchor,
      onAcknowledged: () => {
        const item = this.buildInboxItem(spec.id);
        if (item) {
          this.readHistoryLog.push({
            paneId: item.paneId,
            readAt: Date.now(),
            status: item.status,
            agentKind: item.agentKind,
          });
        }
      },
      onStatusChange: (status) => {
        const prevStatus = this.paneStatus.get(spec.id) ?? "idle";
        this.paneStatus.set(spec.id, status);
        const now = Date.now();
        const lead = this._agents[spec.id]?.lead;
        if (status === "running") this.codexTurns.working(spec.id);
        // The screen is read only on a Codex or agy process lead's running -> done
        // transition. agy has no exact turn signal, so this is its only turn end
        // (no CodexTurnGate).
        const codexEnd =
          lead?.kind === "codex" &&
          lead.source === "process" &&
          prevStatus === "running" &&
          (status === "done" || status === "attention");
        if (
          codexEnd &&
          codexTurnEnded(prevStatus, status, lead, this.rawDialog(spec.id, now)) &&
          this.codexTurns.fallback(spec.id)
        ) {
          paneEvents.emit({ kind: "agent-turn-ended", paneId: spec.id, agent: "codex", at: now });
        }
        if (
          lead?.kind === "agy" &&
          lead.source === "process" &&
          prevStatus === "running" &&
          (status === "done" || status === "attention") &&
          agyTurnEnded(prevStatus, status, lead, this.rawDialog(spec.id, now))
        ) {
          paneEvents.emit({ kind: "agent-turn-ended", paneId: spec.id, agent: "agy", at: now });
        }
        this.statusSince.set(spec.id, Date.now());
        this.wakeRemote();
        this.scheduleInboxChange();
        this.applyPaneStatusClass(spec.id, status);
        const wsId = this.workspaceOfPane(spec.id);
        if (wsId !== null) this.onPaneStatusChange?.(wsId);
      },
      onHotKeysChange: (hotkeys) => {
        this.updatePaneSpec(spec.id, (p) => {
          p.hotkeys = hotkeys;
        });
      },
      sendHotKeyPrompt: (text) => this.sendHotKeyPrompt(spec.id, text),
      onBarResized: () => {
        const ws = this.workspaceOfPane(spec.id);
        if (ws !== null) this.canvases.get(ws)?.reboxPanel(spec.id);
      },
      onBgColorChange: (color) => {
        this.updatePaneSpec(spec.id, (p) => {
          p.bg_color = color ?? "";
        });
      },
    });
  }

  // ── Accounts (CLAUDE_CONFIG_DIR / CODEX_HOME profiles) ────────────────────
  // The backend injects the env vars when a PTY is spawned, so a change here
  // reaches new terminals only; a live pane's badge is flagged "pending".

  get accounts(): readonly AccountProfile[] {
    return this.config.accounts ?? [];
  }

  /// Replace the profile list (Settings → Accounts) and repaint every badge.
  setAccounts(next: AccountProfile[]): void {
    this.config.accounts = next;
    setAccountsList(next);
    this.recomputeQuota();
    this.syncQuotaWatch();
    this.refreshAccountTitles();
    this.persistDebounced();
  }

  /// Ask, then delete a profile: panes that used it fall back to "inherit"
  /// and workspaces to "no default", so nothing keeps pointing at a dead id.
  /// The save is flushed before the login folder goes, and the folder is
  /// removed only when ymux made it (`isManagedAccount`) — a hand-entered
  /// directory is the user's own login and is never touched. Resolves to
  /// whether the account was deleted.
  async deleteAccount(id: string): Promise<boolean> {
    const profile = this.accounts.find((a) => a.id === id);
    if (!profile) return false;
    // A running terminal keeps its login folder open; refuse before anything
    // is removed rather than leave a half-deleted account.
    const live = countLiveOnAccount(
      [...this.paneCaches.values()].flatMap((cache) =>
        [...cache.values()].map((p) => (p instanceof TerminalPane ? p.liveAccountId() : null)),
      ),
      id,
    );
    if (live > 0 && isManagedAccount(profile)) {
      this.notify(fill(t("account.deleteInUse"), { n: String(live) }));
      return false;
    }
    const ok = await askConfirm(
      fill(t("account.deleteConfirm"), { name: profile.name || profile.id }),
      t("settings.accounts.delete"),
    );
    if (!ok) return false;
    this.removeAccount(id);
    await this.flushPendingSave();
    if (isManagedAccount(profile)) {
      try {
        await api.removeAccountDirs(id);
      } catch (e) {
        console.error("remove_account_dirs failed:", e);
        this.notify(
          fill(t("account.removeDirsFailed"), {
            error: describeError(e),
            path: managedAccountRoot(profile),
          }),
        );
      }
    }
    return true;
  }

  private removeAccount(id: string): void {
    clearAccountRefs(this.config.workspaces, id);
    for (const cache of this.paneCaches.values()) {
      for (const pane of cache.values()) {
        if (pane instanceof TerminalPane) {
          pane.setAccount(this.getPaneSpec(pane.id)?.account ?? "");
        }
      }
    }
    this.setAccounts(this.accounts.filter((a) => a.id !== id));
  }

  getWorkspaceAccount(wsId: number): string {
    return this.config.workspaces.find((w) => w.id === wsId)?.account ?? "";
  }

  setWorkspaceAccount(wsId: number, account: string): void {
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    if (!ws || (ws.account ?? "") === account) return;
    ws.account = account;
    this.refreshAccountTitles();
    this.persistDebounced();
  }

  setPaneAccount(paneId: Uuid, account: string): void {
    this.updatePaneSpec(paneId, (p) => {
      p.account = account;
    });
    const pane = this.findPaneById(paneId);
    if (pane instanceof TerminalPane) pane.setAccount(account);
    this.refreshAccountTitles();
  }

  private workspaceAccountOfPane(paneId: Uuid): string {
    const wsId = workspaceIdOfPane(this.config.workspaces, paneId);
    return wsId === null ? "" : this.getWorkspaceAccount(wsId);
  }

  /// The badge for a pane's title row (the effective account), nothing else.
  /// Must not touch the pane: `TerminalPane.isAccountPending()` calls this.
  private accountBadgeOnly(paneId: Uuid): AccountBadge | null {
    return toBadge(
      effectiveAccount(
        this.accounts,
        this.getPaneSpec(paneId)?.account,
        this.workspaceAccountOfPane(paneId),
      ),
    );
  }

  /// Repaint every title row that can show an account badge.
  private refreshAccountTitles(): void {
    for (const [wsId, cache] of this.paneCaches) {
      for (const pane of cache.values()) {
        if (pane instanceof TerminalPane) pane.paintTitle();
      }
      this.canvases.get(wsId)?.refreshTitles();
    }
  }

  /// Mutate the stored PaneSpec for `id` via `patch`, then debounce-persist.
  /// Used by HotKey edits, browser URL changes, and future pane-metadata UIs.
  updatePaneSpec(id: Uuid, patch: (spec: PaneSpec) => void): void {
    for (const ws of this.config.workspaces) {
      if (mutatePanelSpec(ws, id, patch)) {
        this.persistDebounced();
        return;
      }
    }
  }

  /// Look up the current PaneSpec snapshot for an id across all workspaces.
  getPaneSpec(id: Uuid): PaneSpec | null {
    for (const ws of this.config.workspaces) {
      const found = findPanelSpec(ws, id);
      if (found) return found;
    }
    return null;
  }

  /// Update the hotkeys for the currently focused terminal pane. Returns the
  /// new list for the caller to rebind its own UI to, or `null` if no pane is
  /// focused.
  setHotKeysForFocused(hotkeys: HotKeyDef[]): HotKeyDef[] | null {
    const id = this.activePaneId();
    if (!id) return null;
    this.updatePaneSpec(id, (p) => {
      p.hotkeys = hotkeys;
    });
    return hotkeys;
  }

  /// Reconcile the canvas frames with `ws.panels` (new panes are mounted,
  /// closed ones' frames dropped; live pane elements are never re-parented).
  private renderWorkspace(ws: Workspace): void {
    this.canvases.get(ws.id)?.sync();
    this.paintAllFlags(ws.id);
  }

  /// Resolve a shell name against the detected list. Falls back to the first
  /// available shell if the saved name doesn't exist (e.g. the user uninstalled
  /// PowerShell 7 between sessions).
  private resolveShell(name: string): string {
    if (this.shells.some((s) => s.name === name)) return name;
    return this.shells[0]?.name ?? name;
  }

  /// Build and open the terminal right-click menu for `paneId`. The files,
  /// editor and git entries split the clicked pane and inherit its cwd.
  private showPaneContextMenu(paneId: Uuid, ev: MouseEvent): void {
    const pane = this.findPaneById(paneId);
    if (!(pane instanceof TerminalPane)) return;
    // Right-click targets this pane, so split/close act on it. pointerdown
    // has normally focused it already; this makes that independent of
    // whether the platform fires contextmenu on press or on release.
    this.focusedPaneId = paneId;

    const chatSelection = pane.chatOn ? pane.selectedText() : "";
    const entries: ContextMenuEntry[] = [
      {
        label: t("menu.copy"),
        disabled: !pane.hasSelection(),
        onSelect: () => void pane.copySelection(chatSelection || undefined),
      },
      { label: t("menu.paste"), onSelect: () => void pane.paste() },
      ...this.chatMenuEntries(paneId),
      "separator",
      { label: t("shortcut.queuePrompt"), onSelect: () => this.openQueueDialogFor(paneId) },
      { label: t("account.restartTerminal"), onSelect: () => void this.restartTerminal(paneId) },
      ...(this.accounts.length > 0
        ? [{ label: t("account.switch"), onSelect: () => this.showPaneAccountMenu(paneId, ev.clientX, ev.clientY) }]
        : []),
      {
        label: this.isBroadcasting() ? t("broadcast.stop") : t("shortcut.broadcast"),
        onSelect: () => this.toggleBroadcast(),
      },
      "separator",
      { label: t("shortcut.splitH"), onSelect: () => void this.splitFocused("horizontal") },
      { label: t("shortcut.splitV"), onSelect: () => void this.splitFocused("vertical") },
      {
        label: t("menu.openHere"),
        submenu: [
          { label: t("files.here"), onSelect: () => void this.splitFocusedFiles("horizontal") },
          { label: t("editor.split"), onSelect: () => void this.splitFocusedEditor("horizontal") },
          { label: t("git.here"), onSelect: () => void this.splitFocusedGit("horizontal") },
        ],
      },
      {
        label: t("menu.git"),
        submenu: [
          { label: t("git.here"), onSelect: () => void this.splitFocusedGit("horizontal") },
          { label: t("diff.command"), onSelect: () => void this.focusedCwd().then(reviewChangesAt) },
          { label: t("worktree.command"), onSelect: () => void this.openWorktreePane("horizontal") },
        ],
      },
      {
        label: t("menu.agents"),
        // Link to…, start conversation and stop all come from the link provider.
        submenu: [
          ...panelMenuEntries(paneId).filter((e, i) => !(i === 0 && e === "separator")),
          "separator",
          { label: t("fanout.command"), onSelect: () => void this.openFanout() },
          { label: t("fanoutCmp.command"), onSelect: () => void openFanoutCompare() },
        ],
      },
      "separator",
      {
        label: t("shortcut.reopenPane"),
        disabled: !this.canReopenClosedPane(),
        onSelect: () => void this.reopenClosedPane(),
      },
    ];
    showContextMenu(ev.clientX, ev.clientY, entries);
  }

  /// The pane's account picker (second menu, opened from "Switch account…").
  /// A choice goes through `choosePaneAccount`: same spec change as the ⚙
  /// dialog, then the usual "restart now / later" question for a running PTY.
  private showPaneAccountMenu(paneId: Uuid, x: number, y: number): void {
    const entries: ContextMenuEntry[] = [{ header: t("account.title") }];
    for (const c of paneAccountChoices(this.accounts, this.getPaneSpec(paneId)?.account)) {
      const name = c.id === "" ? t("account.inherit") : c.id === ACCOUNT_NONE ? t("account.none") : c.name;
      entries.push({
        label: name,
        checked: c.current,
        onSelect: () => this.choosePaneAccount(paneId, c.id),
      });
    }
    showContextMenu(x, y, entries);
  }

  private placeFor(direction: SplitDir): "right" | "below" {
    return direction === "horizontal" ? "right" : "below";
  }

  /// New panel beside the active one: "horizontal" -> right, "vertical" ->
  /// below, same size. `cwd` starts it there instead of in the parent's
  /// directory. Returns the new pane's id (null when nothing was added).
  async splitFocused(direction: SplitDir, cwd?: string): Promise<Uuid | null> {
    const ws = this.active;
    const focusId = this.activePaneId();
    if (!focusId) return null;
    const existing = findPanelSpec(ws, focusId);
    // Use the picker's currently selected default shell (it lives at
    // `this.shells[0]` after `setDefaultShell`), not the focused pane's
    // shell. Users expect "I picked Git Bash, then split → new pane is Git
    // Bash", which inheritance from the parent silently breaks once you've
    // changed the picker.
    const shellName = this.resolveShell(this.shells[0]?.name ?? "");

    // Inherit the *live* working directory from the parent pane (OSC 7
    // tracked by the Rust backend) rather than the stale initial cwd stored
    // in the config. This means "split while in ~/projects/foo" opens the new
    // pane in ~/projects/foo, not wherever the shell originally started.
    let liveCwd: string | null = null;
    try {
      liveCwd = await api.getPaneCwd(focusId);
    } catch {
      // Backend didn't have a cwd (pane not spawned yet, or shell never
      // emitted OSC 7). Fall through to the config-stored cwd below.
    }
    const inheritedCwd = cwd ?? liveCwd ?? existing?.cwd ?? null;
    const spec = newPane(shellName, inheritedCwd);
    const ok = await this.insertPanel(ws, focusId, this.placeFor(direction), spec, "split spawn failed");
    return ok ? spec.id : null;
  }

  /// Add a panel at the viewport centre (`Ctrl+Shift+T`, the palette, the top
  /// bar's "+").
  ///
  /// The source is the active panel when it is a terminal, else the first
  /// terminal in reading order: the shell, live cwd and account are taken from
  /// it. `launch` is the "+" launcher: it names its own shell, types
  /// `startupCmd` (an agent) and, with `account`, picks the login (`ACCOUNT_NONE`
  /// for the default one). Hotkeys and background colour are not copied.
  async newPanel(launch?: PanelLaunch): Promise<void> {
    const ws = this.active;
    // Not `focusedPaneId`: it still points into the previous workspace after
    // a switch, which made this a silent no-op (`activePane.ts`).
    const activeId = this.activePaneId();
    const isTerminal = (s: PaneSpec): boolean => (s.pane_kind ?? "terminal") === "terminal";
    const activeSpec = activeId ? findPanelSpec(ws, activeId) : null;
    const source =
      activeSpec && isTerminal(activeSpec) ? activeSpec : (readingOrder(ws).find(isTerminal) ?? null);
    const liveCwd = source ? await api.getPaneCwd(source.id).catch(() => null) : null;
    const spec = newPane(
      this.resolveShell(launch?.shell ?? source?.shell ?? this.shells[0]?.name ?? ""),
      liveCwd ?? source?.cwd ?? null,
    );
    spec.startup_cmd = launch?.startupCmd ?? null;
    spec.account = launch?.account ?? source?.account ?? "";
    const panels = panelList(ws);
    const anchor = panels.find((p) => p.spec.id === activeId && p.spec.pane_kind !== "note");
    const size = this.chatSizeFor(ws.id, launch?.agent, anchor);
    let center = launch?.center;
    if (size && anchor && !center) {
      // A column to the anchor's right, tops in line.
      const r = placeBeside({ x: anchor.x + anchor.w - size.w, y: anchor.y, ...size }, "right", panels);
      center = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
    }
    await this.insertPanel(ws, activeId, "center", spec, "new panel spawn failed", { size, center });
  }

  /// The size of a new panel of workspace `wsId` running `agent`, when it will
  /// open as a chat; undefined otherwise. Beside `anchor` it takes the anchor's
  /// height (not the default 500); alone on the canvas, the area's.
  private chatSizeFor(wsId: number, agent: string | undefined, anchor?: Size): Size | undefined {
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    const canvas = this.canvases.get(wsId);
    if (!ws || !canvas || !this.chatEnabled || !isChatAgent(agent) || !this.chatDefaultAgents.includes(agent!)) {
      return undefined;
    }
    const area = visibleWorld(canvas);
    const size = chatPanelSize(this.fontSize, area);
    if (anchor) return nearSize(anchor, DEFAULT_PANEL, this.fontSize) ? size : { w: size.w, h: anchor.h };
    return panelList(ws).length === 0 ? { w: size.w, h: chatPanelSize(this.fontSize, area, area.h).h } : size;
  }

  /// Narrow a panel the user never sized to the chat's width, its top-left
  /// corner kept: a default one takes the chat's height too, one the app made
  /// fill the area keeps its own. Not over a neighbour.
  private widenForChat(id: Uuid): void {
    const wsId = this.panelWorkspace(id);
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    const canvas = ws && this.canvases.get(ws.id);
    if (!ws || !canvas || canvas.isSplit() || canvas.fullscreenId() !== null) return;
    const panel = panelList(ws).find((p) => p.spec.id === id);
    if (!panel) return;
    const font = this.fontSize;
    const area = visibleWorld(canvas);
    const given = givenPanelSize(id);
    const isDefault = nearSize(panel, DEFAULT_PANEL, font);
    const fills =
      (given !== null && nearSize(panel, given, font)) ||
      (panelList(ws).length === 1 && nearSize(panel, area, font));
    if (!isDefault && !fills) return;
    const chat = chatPanelSize(font, area);
    const rect = { x: panel.x, y: panel.y, w: chat.w, h: isDefault ? chat.h : panel.h };
    if (panelList(ws).some((p) => p.spec.id !== id && overlaps(rect, p))) return;
    // The keyboard resize's path: it refits the terminal, once (rule 14).
    if (!canvas.arrangeBegin(id)) return;
    canvas.arrangeSet(id, rect);
    canvas.arrangeEnd(id, true);
    this.persistDebounced();
  }

  /// Add a new memo panel (`pane_kind: "note"`) to workspace `wsId` (default the
  /// active one), centred on `center` (world coordinates) or the view centre;
  /// `placeAtCenter` offsets it from any memo already there so they never
  /// stack exactly. `text` seeds it (the old-notes migration).
  async addMemo(wsId: number = this.activeId, opts?: { center?: Point; text?: string }): Promise<Uuid | null> {
    if (wsId !== this.activeId) await this.activate(wsId);
    const ws = this.active;
    const spec = newPane("", null);
    spec.pane_kind = "note";
    spec.note_text = clipNoteText(opts?.text ?? "");
    spec.note_color = "";
    const ok = await this.insertPanel(ws, null, "center", spec, "memo spawn failed", {
      size: MEMO_PANEL,
      center: opts?.center,
    });
    return ok ? spec.id : null;
  }

  /// The panel bar's right-click menu: fullscreen, rename, close, then
  /// whatever plan 3 registers (`registerPanelMenu`).
  private showPanelFrameMenu(id: Uuid, ev: MouseEvent): void {
    this.focusedPaneId = id;
    const entries: ContextMenuEntry[] = [
      { label: t("canvas.fullscreen"), onSelect: () => this.toggleFullscreenFocused() },
      { label: t("pane.rename"), onSelect: () => void this.promptRenamePane(id) },
      { label: t("canvas.close"), onSelect: () => void this.closePane(id) },
      ...this.chatMenuEntries(id),
      ...this.alignMenuEntries(),
      { label: t("arrange.menu"), onSelect: () => this.startArrange("arrange", id) },
      ...panelMenuEntries(id),
    ];
    showContextMenu(ev.clientX, ev.clientY, entries);
  }

  /// "Show as chat / terminal", only where the panel has the toggle.
  private chatMenuEntries(id: Uuid): ContextMenuEntry[] {
    const state = this.chatToggle(id);
    if (state) {
      return [{ label: t(state.on ? "chat.showTerminal" : "chat.showChat"), onSelect: () => this.toggleChatView(id) }];
    }
    if (!this.chatEnabled) return [];
    const row = this.startChatRowOf(id);
    if (row.kind === "hidden") return [];
    // For the next time the menu opens.
    this.refreshChatAgents();
    const label = t("chat.showChat");
    if (row.kind === "disabled") return [{ label, disabled: true, title: t(`chat.start.${row.reason}`) }];
    return [
      { label, submenu: row.agents.map((a) => ({ label: a.label, onSelect: () => this.startChat(id, a.id) })) },
    ];
  }

  private startChatRowOf(
    id: Uuid,
    switchOn = this.chatEnabled,
    detected = this.chatAgents,
  ): StartChatRow {
    const pane = this.findPaneById(id);
    const term = pane instanceof TerminalPane ? pane : null;
    return startChatRow({
      switchOn,
      isTerminal: term !== null,
      isManager: id === this.managerPane,
      lead: this._agents[id]?.lead?.kind ?? null,
      running: term?.ptyUp() === true,
      busy: term !== null && (term.status === "running" || term.altScreen || term.screenBlock() !== null),
      prompt: shellPrompt(id),
      detected,
      family: this.paneShellFamily(id),
    });
  }

  private refreshChatAgents(): void {
    this.chatAgentsAt = Date.now();
    // A failed scan keeps what was known.
    void api.detectAgents().then(
      (agents) => (this.chatAgents = agents),
      (e) => console.warn("detect_agents failed:", describeError(e)),
    );
  }

  /// Start `agent` in this terminal's own shell and show it as a chat once it
  /// is ready (`ChatReadyLatch`: a trust screen stays in the terminal).
  private startChat(id: Uuid, agent: string): void {
    // The menu may have been open for a while.
    const pane = this.findPaneById(id);
    const row = this.startChatRowOf(id);
    if (row.kind === "disabled") showToast(t(`chat.start.${row.reason}`));
    if (row.kind !== "agents" || !(pane instanceof TerminalPane)) return;
    const command = row.agents.find((a) => a.id === agent)?.command;
    if (!command) return;
    // As the startup command is typed: submitted outside xterm's `onData`,
    // and no prompt whose echo the screen checks should ignore.
    const before = this.getPaneSpec(id)?.view_mode ?? "";
    pane.noteSubmit();
    this.setViewMode(id, "chat");
    this.widenForChat(id);
    void pane.writeRaw(`${command}\r`).catch((e) => {
      this.updatePaneSpec(id, (p) => {
        p.view_mode = before;
      });
      reportWriteFailure(id, e);
    });
  }

  /// The installed chat agents, as last detected (re-read now and then).
  private startableAgents(): string[] {
    if (Date.now() - this.chatAgentsAt > 60_000) this.refreshChatAgents();
    return CHAT_AGENTS.filter((id) => this.chatAgents?.some((a) => a.id === id));
  }

  /// The phone's "Show as chat" start: the same line, but no view, focus or
  /// panel size changes, and it works with the chat view off.
  private async startAgentFor(id: Uuid, agent: string, deadlineMs: number): Promise<StartAgentResult> {
    const detected = await api.detectAgents().catch((e) => {
      console.warn("detect_agents failed:", describeError(e));
      return null;
    });
    if (!detected) return "failed";
    this.chatAgents = detected;
    // Nothing is awaited between this look at the shell and the write.
    const pane = this.findPaneById(id);
    if (!(pane instanceof TerminalPane) || id === this.managerPane) return "gone";
    const row = this.startChatRowOf(id, true, detected);
    if (row.kind === "hidden") return this._agents[id]?.lead ? "already" : "gone";
    if (row.kind === "disabled") {
      if (row.reason === "otherAgent") return "already";
      if (row.reason === "notRunning") return "gone";
      return row.reason === "noAgent" ? "missing" : "busy";
    }
    const command = row.agents.find((a) => a.id === agent)?.command;
    if (!command) return "missing";
    if (Date.now() > deadlineMs - 500) return "failed";
    try {
      pane.noteSubmit();
      await pane.writeRaw(`${command}\r`);
    } catch (e) {
      reportWriteFailure(id, e);
      return "failed";
    }
    return "sent";
  }

  /// Align / arrange entries for the active canvas's selection (2+ panels).
  private alignMenuEntries(): ContextMenuEntry[] {
    const canvas = this.canvases.get(this.activeId);
    const n = canvas?.selectedIds().length ?? 0;
    if (!canvas || n < 2) return [];
    return [
      "separator",
      ...ALIGN_ACTIONS.filter((a) => n >= alignMinCount(a)).map((action): ContextMenuEntry => ({
        label: t(`canvas.align.${action}`),
        onSelect: () => canvas.alignSelection(action),
      })),
    ];
  }

  /// Palette: run an align action on the active canvas's selection.
  alignSelection(action: AlignAction): void {
    this.canvases.get(this.activeId)?.alignSelection(action);
  }

  /// Rename prompt for panel `id` (its bar's menu). Writes the title into
  /// that pane's own `PaneSpec`.
  private async promptRenamePane(paneId: Uuid): Promise<void> {
    const current = this.getPaneSpec(paneId)?.title ?? "";
    const next = await askText(t("pane.rename"), current);
    if (next === null) return;
    const trimmed = next.trim();
    const title = trimmed.length > 0 ? trimmed : null;
    this.updatePaneSpec(paneId, (p) => {
      p.title = title;
    });
    const pane = this.findPaneById(paneId);
    (pane as { setTitle?: (t: string | null) => void } | undefined)?.setTitle?.(title);
    this.refreshTabChrome();
  }

  /// A files pane pressed Enter on a text file (spec §3.7). It opens in the
  /// viewer panel of `activePaneId()`: for a files pane that is the editor
  /// panel opened to its right; for the dock, whose pane is outside the
  /// canvas and never becomes the active one, it is the pane that was active
  /// before the dock took focus.
  ///
  /// One viewer panel per anchor: the second Enter re-points the same editor
  /// pane (`EditorPane.openFile`) rather than opening another. No PTY is
  /// killed or respawned — the editor asks before replacing an unsaved
  /// buffer, and keeps it if the user cancels.
  ///
  /// `anchorId` targets a specific panel instead — a terminal whose output had
  /// a Markdown path Ctrl/Cmd+clicked passes its own id, so the viewer opens
  /// beside *that* terminal even if another pane holds focus. An anchor that is
  /// not in the active workspace falls back to `activePaneId()`.
  async openFileInViewerTab(path: string, anchorId?: Uuid): Promise<void> {
    if (!path) return;
    const target = this.viewerTarget(anchorId);
    if (!target) return;
    await this.openEditorViewer(path, target.ws, target.targetId);
  }

  /// The editor viewer of `targetId` in `ws` shows `path`. Resolves to that
  /// editor panel's id, or null when nothing was opened (the user kept an
  /// unsaved buffer, or the panel could not be added).
  private async openEditorViewer(path: string, ws: Workspace, targetId: Uuid): Promise<Uuid | null> {
    const reuse = this.viewerToReuse(ws, targetId, "editor");
    if (reuse instanceof EditorPane) {
      // Show the panel first, so the unsaved-changes prompt (if any) is asked
      // over the buffer it is about.
      await this.focusPane(reuse.id);
      return (await reuse.openFile(path)) ? reuse.id : null;
    }
    const spec = newPane("", null);
    spec.pane_kind = "editor";
    spec.file_path = path;
    return (await this.insertViewer(ws, targetId, "editor", spec, "viewer panel spawn failed")) ? spec.id : null;
  }

  /// An image from a files pane (double-click / Enter): shown in the image
  /// panel beside the anchor, reused by the next image from the same anchor.
  async openImageViewer(path: string, anchorId?: Uuid): Promise<void> {
    if (!path) return;
    const target = this.viewerTarget(anchorId);
    if (!target) return;
    const { ws, targetId } = target;
    const reuse = this.viewerToReuse(ws, targetId, "image");
    if (reuse instanceof ImagePane) {
      await this.focusPane(reuse.id);
      await reuse.openFile(path);
      return;
    }
    const spec = newPane("", null);
    spec.pane_kind = "image";
    spec.file_path = path;
    await this.insertViewer(ws, targetId, "image", spec, "image panel spawn failed");
  }

  /// An HTML file from a files pane: its source in the editor panel and, to the
  /// editor's right, a browser panel showing the page through the loopback
  /// preview server (rule 20), scripts running. Both are reused per anchor.
  /// The workspace and anchor are fixed up front: nothing is inserted anywhere
  /// else if the user switches meanwhile. A cancelled editor open stops here;
  /// a refused or failed preview still leaves the source open, with a note.
  async openHtmlPreview(path: string, anchorId?: Uuid): Promise<void> {
    if (!path) return;
    const target = this.viewerTarget(anchorId);
    if (!target) return;
    const { ws, targetId } = target;
    const editorId = await this.openEditorViewer(path, ws, targetId);
    if (!editorId) return;
    let url: string;
    try {
      url = await fsApi.htmlPreviewOpen(path);
    } catch (e) {
      const note = previewUnavailableText(describeFsError(e));
      const editor = this.paneCaches.get(ws.id)?.get(editorId);
      if (editor instanceof EditorPane) editor.note(note);
      return;
    }
    // The workspace or the editor may have gone while the server answered.
    if (!this.paneCaches.has(ws.id) || !findPanelSpec(ws, editorId)) return;
    const reuse = this.viewerToReuse(ws, targetId, "embedded_browser", "preview");
    if (reuse instanceof EmbeddedBrowserPane) {
      this.updatePaneSpec(reuse.id, (p) => {
        p.url = url;
        p.preview_path = path;
      });
      reuse.navigateTo(url);
      return;
    }
    const spec = newPane("", null);
    spec.pane_kind = "embedded_browser";
    spec.url = url;
    spec.preview_path = path;
    await this.insertViewer(ws, editorId, "preview", spec, "preview panel spawn failed", targetId);
  }

  /// Reload every preview panel whose HTML file's folder holds `saved` (an
  /// editor just wrote it). Containment is decided in Rust (rule 15).
  private async reloadPreviewsOf(saved: string): Promise<void> {
    for (const [wsId, cache] of this.paneCaches) {
      const ws = this.config.workspaces.find((w) => w.id === wsId);
      if (!ws) continue;
      for (const [id, pane] of cache) {
        if (!(pane instanceof EmbeddedBrowserPane)) continue;
        const dir = parentPath(findPanelSpec(ws, id)?.preview_path ?? "");
        if (!dir) continue;
        const inside = await fsApi.pathsWithin(dir, [saved]).catch(() => [false]);
        if (inside[0]) pane.reload();
      }
    }
  }

  /// The workspace and anchor a viewer opens beside: `anchorId` when it is a
  /// panel of the active workspace, else the active pane.
  private viewerTarget(anchorId?: Uuid): { ws: Workspace; targetId: Uuid } | null {
    const ws = this.active;
    const targetId = anchorId && findPanelSpec(ws, anchorId) ? anchorId : this.activePaneId();
    return targetId ? { ws, targetId } : null;
  }

  /// The live viewer pane registered for `targetId` under `slot` (default
  /// `kind`) whose panel is still of `kind`, if any.
  private viewerToReuse(ws: Workspace, targetId: Uuid, kind: string, slot: string = kind): Pane | undefined {
    const action = viewerAction(
      this.viewerTabs.get(viewerKey(targetId, slot)),
      panelSpecs(ws).map((s) => s.id),
      (id) => findPanelSpec(ws, id)?.pane_kind,
      kind,
    );
    return action.kind === "reuse" ? this.paneCaches.get(ws.id)?.get(action.paneId) : undefined;
  }

  /// Insert a viewer panel to the right of `beside` and register it as
  /// `targetId`'s `slot` viewer. Registered before the (async) spawn so a quick
  /// second open reuses it; `viewerAction` re-validates against the live
  /// panels either way.
  private async insertViewer(
    ws: Workspace,
    beside: Uuid,
    slot: string,
    spec: PaneSpec,
    failure: string,
    targetId: Uuid = beside,
  ): Promise<boolean> {
    const key = viewerKey(targetId, slot);
    this.viewerTabs.set(key, spec.id);
    const ok = await this.insertPanel(ws, beside, "right", spec, failure);
    if (!ok) this.viewerTabs.delete(key);
    return ok;
  }

  /// Forget viewer registrations that name a closed pane (as anchor or viewer).
  private forgetViewer(id: Uuid): void {
    for (const [key, viewer] of [...this.viewerTabs]) {
      if (viewerKeyIsOf(key, id) || viewer === id) this.viewerTabs.delete(key);
    }
  }

  /// Add `spec` as a panel of `ws`: beside `anchorId` ("right" / "below", the
  /// anchor's size) or at the viewport centre ("center", the anchor's size else
  /// `DEFAULT_PANEL`), shifted past overlaps. Mounts and spawns the pane and
  /// scrolls it into view. A "right" / "below" with no such anchor falls back
  /// to the centre. False only when the workspace has no canvas.
  private async insertPanel(
    ws: Workspace,
    anchorId: Uuid | null,
    place: "right" | "below" | "center",
    spec: PaneSpec,
    failure: string,
    at?: { size?: Size; center?: Point },
    /// Opened for the manager: no scroll into view, no focus.
    background = false,
    /// A terminal whose shell did not come up is a failure (the pane stays
    /// in the tree for the caller to close). Others keep the old behaviour.
    strictSpawn = false,
  ): Promise<boolean> {
    const canvas = this.canvases.get(ws.id);
    if (!canvas) return false;
    const list = panelList(ws);
    const others: Rect[] = list.map((p) => ({ x: p.x, y: p.y, w: p.w, h: p.h }));
    const anchor = anchorId ? list.find((p) => p.spec.id === anchorId) : undefined;
    let rect =
      anchor && place !== "center"
        ? placeBeside({ x: anchor.x, y: anchor.y, w: anchor.w, h: anchor.h }, place, others)
        : placeAtCenter(
            at?.center ?? canvas.viewportCenterWorld(),
            at?.size ?? (anchor ? { w: anchor.w, h: anchor.h } : DEFAULT_PANEL),
            others,
          );
    // A native browser is live only at 100% and fully in view: a brand-new one
    // is made to fit the area so it opens live.
    const nativeBrowser = spec.pane_kind === "native_browser" || spec.pane_kind === "embedded_browser";
    if (nativeBrowser && !canvas.isSplit()) rect = shrinkToArea(rect, canvas.areaSize(), 24);
    addPanel(ws, spec, rect);
    // Split layout: the tile goes into the tree next to the anchor (right = a
    // horizontal split, below = vertical, centre = the anchor tile's longer side).
    canvas.splitInsert(spec.id, anchorId, place === "right" ? "h" : place === "below" ? "v" : null);
    const cache = this.paneCaches.get(ws.id)!;
    const pane = this.createPane(spec);
    cache.set(spec.id, pane);
    this.renderWorkspace(ws);
    // A fullscreen panel would hide the new one while focus moves to it:
    // hand fullscreen over so what has focus is what is shown.
    const fs = background ? null : fullscreenAfterInsert(canvas.fullscreenId(), spec.id);
    if (fs !== null) canvas.setFullscreen(fs);
    if (nativeBrowser && !background) canvas.showAtFullZoom(spec.id);
    else if (!background) canvas.ensureVisible(spec.id);
    try {
      await pane.spawn();
      // The user may have switched workspace while the shell started.
      if (this.activeId === ws.id && !background) pane.focus();
    } catch (e) {
      console.error(failure, e);
    }
    this.persistDebounced();
    if (strictSpawn && pane instanceof TerminalPane && !pane.ptyUp()) return false;
    return true;
  }

  /// The label a tab shows: the user's title, else the running program from
  /// the process scan, else the shell name (`src/terminal/tabLabel.ts`).
  tabLabelFor(paneId: Uuid): string {
    const spec = this.getPaneSpec(paneId);
    if (spec?.pane_kind === "token_usage") return spec.title || t("usage.title");
    // A memo shows its first line.
    if (spec?.pane_kind === "note") return spec.title || noteTitle(spec.note_text ?? "", t("memo.title"));
    // A files pane has no shell or process: its label is the folder it shows.
    if (spec?.pane_kind === "files") {
      return spec.title || (spec.cwd ? baseName(spec.cwd) : t("files.title"));
    }
    // A git pane: its repository's folder name (the pane keeps the root in cwd).
    if (spec?.pane_kind === "git") {
      const pane = this.findPaneById(paneId);
      if (pane instanceof GitPane) return pane.label();
      return spec.title || (spec.cwd ? baseName(spec.cwd) : t("git.title"));
    }
    // An image pane: its file's name.
    if (spec?.pane_kind === "image") {
      return spec.title || (spec.file_path ? fileName(spec.file_path) : t("image.title"));
    }
    // A preview browser: the HTML file it shows.
    if (spec?.preview_path && spec.pane_kind !== "terminal") return spec.title || fileName(spec.preview_path);
    // An editor pane: its file's name, marked while it has unsaved edits.
    if (spec?.pane_kind === "editor") {
      const base = spec.title || (spec.file_path ? fileName(spec.file_path) : t("editor.untitled"));
      const pane = this.findPaneById(paneId);
      return pane instanceof EditorPane && pane.isDirty() ? `${base} ●` : base;
    }
    return tabLabel({
      title: spec?.title ?? null,
      shell: spec?.shell ?? "",
      process: this._paneLabels[paneId] ?? null,
      fallback: t("terminal.defaultTitle"),
    });
  }

  /// A new `panes:labels` snapshot. Only the panel titles and the tree are
  /// repainted — never a full layout render, which would detach every
  /// terminal every couple of seconds.
  applyPaneLabels(next: Record<Uuid, string>): void {
    this._paneLabels = next;
    this.refreshTabChrome();
    this.notifyTree();
  }

  private refreshTabChrome(): void {
    this.canvases.get(this.activeId)?.refreshTitles();
  }

  /// Add a panel beside the focused one in a fresh git worktree rooted shell. Prompts
  /// for a branch name, creates the worktree via the backend, then spawns a
  /// terminal pane whose cwd is the new worktree directory.
  async openWorktreePane(direction: SplitDir): Promise<void> {
    const ws = this.active;
    const focusId = this.activePaneId();
    if (!focusId) return;
    const existing = findPanelSpec(ws, focusId);

    // Resolve the same way `splitFocused` does: prefer the live cwd tracked
    // by the backend (OSC 7), fall back to the config-stored cwd.
    let liveCwd: string | null = null;
    try {
      liveCwd = await api.getPaneCwd(focusId);
    } catch {
      // Backend didn't have a cwd (pane not spawned yet, or shell never
      // emitted OSC 7). Fall through to the config-stored cwd below.
    }
    const baseCwd = liveCwd ?? existing?.cwd ?? null;
    if (!baseCwd) {
      console.warn("worktree: could not resolve base cwd for pane", focusId);
      void api.notify(t("worktree.command"), t("worktree.noCwd")).catch(() => {});
      return;
    }

    if (!(await api.gitIsRepo(baseCwd))) {
      console.warn("worktree: not a git repo", baseCwd);
      void api.notify(t("worktree.command"), t("worktree.notRepo")).catch(() => {});
      return;
    }

    const branch = await promptWorktreeBranch(`agent/${crypto.randomUUID().slice(0, 6)}`);
    if (!branch) return;
    // Check the anchor is still there *before* creating anything on disk: the
    // pane may have closed while the prompt was up.
    if (!findPanelSpec(ws, focusId)) return;

    let wtPath: string;
    try {
      wtPath = await api.gitWorktreeAdd(baseCwd, branch, this.worktreeBaseDir);
    } catch (e) {
      console.error("worktree add failed", e);
      const reason = e instanceof Error ? e.message : String(e);
      void api.notify(t("worktree.command"), `${t("worktree.addFailed")} ${reason}`).catch(() => {});
      return;
    }

    const shellName = this.resolveShell(this.shells[0]?.name ?? "");
    const spec = newPane(shellName, wtPath);
    spec.worktree_path = wtPath;
    await this.insertPanel(ws, focusId, this.placeFor(direction), spec, "worktree spawn failed");
  }

  // ── Fan-out ───────────────────────────────────────────────────────────────
  /// Serialises the timeout dialogs: `Dialog` shows one at a time and a second
  /// would cancel the first.
  private fanoutDialogs: Promise<void> = Promise.resolve();

  /// "Fan out prompt to agents…": ask, then `startFanout`.
  async openFanout(): Promise<void> {
    const notify = (body: string) =>
      void api.notify(t("fanout.command"), body).catch(() => {});
    const cwd = await this.focusedCwd();
    if (!cwd) return notify(t("worktree.noCwd"));
    let repo: string;
    let branches;
    try {
      repo = await gitApi.repoRoot(cwd);
      branches = await gitApi.branches(repo);
    } catch {
      return notify(t("worktree.notRepo"));
    }
    const detected = await api.detectAgents().catch(() => []);
    const req = await askFanout({
      repo,
      branches,
      agents: laneAgents(detected),
      accounts: this.accounts,
    });
    if (req) await this.startFanout(req, detected);
  }

  /// Create one worktree per lane, lay the lanes out, start the plain agent
  /// CLIs, and hand each its prompt once it is ready. A lane that cannot be
  /// created is reported; the ones that were created are kept and started.
  /// The base is resolved to one sha first, so every lane starts from the
  /// same commit.
  async startFanout(req: FanoutRequest, detected: readonly DetectedAgent[]): Promise<void> {
    const ack = (body: string) =>
      askChoice(t("fanout.title"), body, [{ id: "ok", label: t("dialog.ok"), primary: true }]);
    let start: string;
    try {
      start = await gitApi.resolveCommit(req.repo, req.base);
    } catch (e) {
      await ack(fill(t("fanout.laneFailed"), { lanes: `${req.base}: ${gitErrorText(e)}` }));
      return;
    }
    const runId = newRunId(new Date(), Math.random);
    const existing = await gitApi
      .branches(req.repo)
      .then((b) => b.local)
      .catch(() => [] as string[]);
    const branches = laneBranches(req.prefix, runId, req.lanes, existing);
    const shell = this.resolveShell(this.shells[0]?.name ?? "");
    const family = shellFamilyFromExecutable(this.shells.find((s) => s.name === shell)?.executable);
    const specs: PaneSpec[] = [];
    const failed: string[] = [];
    for (let i = 0; i < req.lanes.length; i++) {
      const lane = req.lanes[i];
      const agent = detected.find((a) => a.id === lane.agent);
      const command = agent ? plainAgentCommand(agent, family) : null;
      if (!agent || command === null) {
        failed.push(`${branches[i]}: ${fill(t("fanout.noAgentCmd"), { agent: lane.agent })}`);
        continue;
      }
      try {
        const path = await gitApi.worktreeAddFrom(
          req.repo,
          branches[i],
          this.worktreeBaseDir,
          start,
          runId,
        );
        specs.push(
          laneSpec({ shell, path, command, account: lane.account, title: branches[i] }),
        );
      } catch (e) {
        failed.push(`${branches[i]}: ${gitErrorText(e)}`);
      }
    }
    if (failed.length > 0) await ack(fill(t("fanout.laneFailed"), { lanes: failed.join("\n") }));
    if (specs.length === 0) return;

    const wsId = await this.placeFanout(specs, req.newWorkspace);
    if (wsId === null) {
      // The worktrees exist; never leave them unannounced.
      await ack(
        fill(t("fanout.placeFailed"), {
          lanes: specs.map((s) => `${s.title ?? ""}: ${s.worktree_path ?? s.cwd ?? ""}`).join("\n"),
        }),
      );
      return;
    }

    const cache = this.paneCaches.get(wsId);
    for (const spec of specs) {
      const pane = cache?.get(spec.id);
      if (!(pane instanceof TerminalPane)) continue;
      const lane = spec.title ?? "";
      pane.setPendingPrompt(req.prompt, {
        lead: () => this._agents[spec.id]?.lead ?? null,
        snapshotAt: () => this.agentSnapshotAt,
        submit: req.submit,
        onState: (s) => this.onFanoutLaneState(spec.id, lane, req.prompt, s),
      });
    }
    showFanoutNotice(specs.length);
  }

  /// Put the lane panes on screen and spawn them: as a grid of panels at the
  /// viewport centre of this workspace, or (when asked and one is free) as a
  /// grid filling a new workspace, each falling back to the other. Returns the
  /// workspace they landed in, or null when nothing worked.
  private async placeFanout(specs: PaneSpec[], newWorkspace: boolean): Promise<number | null> {
    const room = () => visibleCount(this.config.workspaces) < MAX_WORKSPACES;
    const separate = newWorkspace && room();

    const inNewWorkspace = async (): Promise<number | null> => {
      if (!room()) return null;
      const id = this.lowestFreeId();
      const area = measureArea(this.host);
      const center: Point = { x: area.w / 2, y: area.h / 2 };
      await this.activate(id, fanoutPanels(specs, center, fanoutCell(specs.length, area)));
      return id;
    };
    const here = async (): Promise<number | null> => {
      const ws = this.active;
      const canvas = this.canvases.get(ws.id);
      if (!canvas) return null;
      const grid = fanoutPanels(specs, canvas.viewportCenterWorld(), DEFAULT_PANEL);
      // Shift the whole grid as one block clear of what is already there.
      const x0 = Math.min(...grid.map((p) => p.x));
      const y0 = Math.min(...grid.map((p) => p.y));
      const w = Math.max(...grid.map((p) => p.x + p.w)) - x0;
      const h = Math.max(...grid.map((p) => p.y + p.h)) - y0;
      const placed = placeAtCenter(
        canvas.viewportCenterWorld(),
        { w, h },
        panelList(ws).map((p) => ({ x: p.x, y: p.y, w: p.w, h: p.h })),
      );
      const dx = placed.x - x0;
      const dy = placed.y - y0;
      const cache = this.paneCaches.get(ws.id)!;
      for (const p of grid) {
        addPanel(ws, p.spec, { x: p.x + dx, y: p.y + dy, w: p.w, h: p.h });
        cache.set(p.spec.id, this.createPane(p.spec));
      }
      this.renderWorkspace(ws);
      canvas.ensureVisible(specs[0].id);
      for (const spec of specs) {
        try {
          await cache.get(spec.id)?.spawn();
        } catch (e) {
          console.error("fanout spawn failed", e);
        }
      }
      this.persistDebounced();
      return ws.id;
    };

    const attempts = separate ? [inNewWorkspace, here] : [here, inNewWorkspace];
    for (const attempt of attempts) {
      try {
        const id = await attempt();
        if (id !== null) return id;
      } catch (e) {
        console.error("fanout placement failed", e);
      }
    }
    return null;
  }

  private onFanoutLaneState(
    paneId: Uuid,
    lane: string,
    prompt: string,
    state: PendingPromptState,
  ): void {
    const notify = (body: string) =>
      void api.notify(t("fanout.command"), body).catch(() => {});
    // Leaving "blocked": take back the attention markWaiting raised.
    if (state !== "blocked" && this.fanoutBlocked.delete(paneId)) {
      const pane = this.findPaneById(paneId);
      if (pane instanceof TerminalPane) pane.markWaitingCleared();
      this.notifyTree();
    }
    if (state === "blocked") {
      // Show up in the inbox / status dots, and say what to do.
      this.fanoutBlocked.add(paneId);
      const pane = this.findPaneById(paneId);
      if (pane instanceof TerminalPane) pane.markWaiting();
      this.notifyTree();
      notify(fill(t("fanout.blocked"), { lane }));
    }
    if (state === "check") notify(fill(t("fanout.check"), { lane }));
    else if (state === "pasted") notify(fill(t("fanout.pasted"), { lane }));
    else if (state === "failed") notify(fill(t("fanout.sendFailed"), { lane }));
    else if (state === "unsent") {
      notify(fill(t("fanout.unsent"), { lane }));
      this.fanoutDialogs = this.fanoutDialogs.then(async () => {
        const a = await askChoice(fill(t("fanout.unsent"), { lane }), null, [
          { id: "enter", label: t("fanout.pressEnter"), primary: true },
          { id: "close", label: t("dialog.cancel") },
        ]);
        if (a?.id === "enter" && !(await this.submitPending(paneId, prompt))) {
          notify(`${lane}: ${t("fanout.notSent")}`);
        }
      });
    } else if (state === "timeout") {
      this.fanoutDialogs = this.fanoutDialogs.then(async () => {
        const a = await askChoice(fill(t("fanout.timeout"), { lane }), null, [
          { id: "send", label: t("fanout.sendNow"), primary: true },
          { id: "copy", label: t("fanout.copy") },
          { id: "close", label: t("dialog.cancel") },
        ]);
        if (a?.id === "copy") {
          await navigator.clipboard.writeText(prompt).catch(() => {});
        } else if (a?.id === "send") {
          const res = await this.sendToPane(paneId, prompt, true, undefined, { from: null, kind: "prompt" });
          if (res === "pasted") notify(fill(t("fanout.unsent"), { lane }));
          else if (res !== "sent") notify(`${lane}: ${t("fanout.notSent")}`);
        }
      });
    }
  }

  /// Press Enter for a prompt already typed into `paneId` (`echoOf`), under
  /// the same conditions as a fan-out submit: a lead present and not waiting,
  /// no dialog showing, and a fresh agent snapshot after the keypress is due.
  private async submitPending(paneId: Uuid, echoOf: string): Promise<boolean> {
    const pane = this.findPaneById(paneId);
    if (!(pane instanceof TerminalPane)) return false;
    const fit = () => {
      const l = this._agents[paneId]?.lead;
      return !!l && l.status !== "waiting" && pane.screenBlock(echoOf, true) === null;
    };
    if (!fit()) return false;
    return pane.submitAfterPaste(0, fit, () => this.agentSnapshotAt);
  }

  /// Add a browser panel beside the focused one instead of a terminal. URL
  /// defaults to `about:blank` so the user can type into the URL bar.
  async splitFocusedBrowser(direction: SplitDir, url: string = "", center?: Point): Promise<void> {
    const ws = this.active;
    const focusId = this.activePaneId();
    if (!focusId && !center) return;
    const spec: PaneSpec = {
      id: crypto.randomUUID(),
      title: null,
      shell: "",
      cwd: null,
      startup_cmd: null,
      env: [],
      pane_kind: "embedded_browser",
      url: url || null,
      hotkeys: [],
    };
    await this.insertPanel(ws, focusId, center ? "center" : this.placeFor(direction), spec, "browser split failed", { center });
  }

  /// Add a files panel beside the focused one, showing the focused pane's
  /// live directory (its OSC 7 cwd, else its stored cwd; a files pane's stored
  /// cwd *is* the folder it shows).
  async splitFocusedFiles(direction: SplitDir, center?: Point): Promise<void> {
    const ws = this.active;
    const focusId = this.activePaneId();
    if (!focusId && !center) return;
    const liveCwd = focusId ? await api.getPaneCwd(focusId).catch(() => null) : null;
    const spec = newPane("", liveCwd ?? (focusId ? findPanelSpec(ws, focusId)?.cwd : null) ?? null);
    spec.pane_kind = "files";
    await this.insertPanel(ws, focusId, center ? "center" : this.placeFor(direction), spec, "files split failed", { center });
  }

  /// Add a persistent monitor beside the focused pane.
  async splitFocusedTokenUsage(direction: SplitDir): Promise<void> {
    const ws = this.active;
    const focusId = this.activePaneId();
    if (!focusId) return;
    const spec = newPane("", null);
    spec.pane_kind = "token_usage";
    await this.insertPanel(ws, focusId, this.placeFor(direction), spec, "token usage split failed");
  }

  /// Open the repository of the focused pane in a following Git pane.
  async splitFocusedGit(direction: SplitDir, center?: Point): Promise<void> {
    const ws = this.active;
    const focusId = this.activePaneId();
    if (!focusId && !center) return;
    const liveCwd = focusId ? await api.getPaneCwd(focusId).catch(() => null) : null;
    const spec = newPane("", liveCwd ?? (focusId ? findPanelSpec(ws, focusId)?.cwd : null) ?? null);
    spec.pane_kind = "git";
    await this.insertPanel(ws, focusId, center ? "center" : this.placeFor(direction), spec, "git split failed", { center });
  }

  /// Add an empty editor panel beside the focused one (its empty state offers
  /// "Open file…"). Files reach an editor mostly through a files pane's Enter
  /// (`openFileInViewerTab`).
  async splitFocusedEditor(direction: SplitDir, center?: Point): Promise<void> {
    const ws = this.active;
    const focusId = this.activePaneId();
    if (!focusId && !center) return;
    const spec = newPane("", null);
    spec.pane_kind = "editor";
    spec.file_path = "";
    await this.insertPanel(ws, focusId, center ? "center" : this.placeFor(direction), spec, "editor split failed", { center });
  }

  /// Add a terminal panel to the right of `anchorId` (or the active pane) whose
  /// cwd is `dir` — a files pane's "Open terminal here".
  async splitTerminalAt(anchorId: Uuid | null, dir: string): Promise<void> {
    const ws = this.active;
    const target = anchorId && findPanelSpec(ws, anchorId) ? anchorId : this.activePaneId();
    if (!target) return;
    const spec = newPane(this.resolveShell(this.shells[0]?.name ?? ""), dir);
    await this.insertPanel(ws, target, "right", spec, "terminal split failed");
  }

  /// Bring back the most recently closed pane (within its grace period) as a
  /// panel at the viewport centre. It keeps its pane id, so `spawn()` finds
  /// the scrollback file and agent session that `closePane` left in place and
  /// resumes the agent the way a restart does. Resolves false when there is
  /// nothing to reopen.
  async reopenClosedPane(): Promise<boolean> {
    const now = Date.now();
    const entry = this.closedStack.pop(now);
    if (!entry) {
      // Expired entries still hold files: let them go.
      this.forgetClosed(this.closedStack.expire(now));
      showToast(t("pane.reopenNone"));
      return false;
    }
    this.forgetClosed([]);
    const ws = this.active;
    // At the viewport centre, the active panel's size; a chat where it stood.
    const r = entry.rect;
    const at = r && { size: { w: r.w, h: r.h }, center: { x: r.x + r.w / 2, y: r.y + r.h / 2 } };
    await this.insertPanel(ws, this.activePaneId(), "center", entry.spec, "reopen spawn failed", at);
    if (!findPanelSpec(ws, entry.spec.id)) {
      this.deleteClosedFiles(entry.spec.id);
      return false;
    }
    return true;
  }

  /// Whether "Reopen closed pane" has anything to open (the context menu's
  /// enabled state).
  canReopenClosedPane(): boolean {
    return this.closedStack.canReopen(Date.now());
  }

  /// Close the currently focused pane.
  async closeFocused(): Promise<void> {
    // Not `focusedPaneId`: after a keyboard workspace switch it still names a
    // pane in the hidden workspace, and closing that kills an unseen shell.
    const id = this.activePaneId();
    if (!id) return;
    await this.closePane(id);
  }

  /// Close a pane by id without any prompt of its own (see `closePane`'s
  /// `quiet`). Resolves whether the pane is gone: false when it stayed open.
  async closePaneQuietly(id: Uuid): Promise<boolean> {
    if (!this.findPaneById(id)) return true;
    await this.closePane(id, true);
    return !this.findPaneById(id);
  }

  /// Close one pane. Closing the last panel of a workspace adds a fresh
  /// default terminal in its place: a canvas workspace never reaches zero
  /// panels (migration would resurrect the old root layout).
  ///
  /// Resolves `false` when the pane stayed open — the unsaved-changes guard
  /// (spec §3.5) said no, or a close of it is already waiting on that guard.
  ///
  /// `quiet` is for a caller that already got the user's go-ahead for the whole
  /// operation and is about to delete the pane's worktree: no live-agent
  /// confirm, no worktree-removal offer, and no reopen-stack entry (its
  /// scrollback and agent session go at once, so it cannot be brought back).
  private async closePane(id: Uuid, quiet = false): Promise<boolean> {
    // The guard runs first, before anything about the tree is captured: the
    // prompt is async, and the layout (even the active workspace) can change
    // while it is open.
    if (this.closing.has(id)) return false;
    const guarded = this.findPaneById(id);
    const agents = quiet ? [] : liveAgentNames(this._agents, [id]);
    // Queued prompts die with the pane (a reopened pane starts with none), so
    // they are worth a confirm even without a live agent.
    const queued = quiet ? 0 : this.promptQueues.count(id);
    if (agents.length || queued > 0) {
      this.closing.add(id);
      let ok = false;
      try {
        const message = agents.length
          ? fill(t("pane.closeAgent"), { agent: joinAgentNames(agents) }) +
            (queued > 0 ? " " + fill(t("pane.queuedNote"), { n: queued }) : "")
          : fill(t("pane.closeQueued"), { n: queued });
        ok = await askConfirm(message, t("pane.closeAgentOk"));
      } finally {
        this.closing.delete(id);
      }
      if (!ok) return false;
    }
    if (guarded?.canClose) {
      this.closing.add(id);
      let ok = false;
      try {
        ok = await guarded.canClose();
      } catch (e) {
        console.error("close guard failed; keeping the pane", e);
      } finally {
        this.closing.delete(id);
      }
      if (!ok) return false;
    }
    // Awaited before the tree is touched (the rest of the close is
    // synchronous on purpose): a terminal's scrollback is written out and its
    // live cwd read while the PTY still exists, for "Reopen closed pane".
    let liveCwd: string | null = null;
    const toClose = this.findPaneById(id);
    if (toClose instanceof TerminalPane) {
      await Promise.race([toClose.flushScrollbackIfNeeded(), new Promise((r) => setTimeout(r, 1000))]);
      try {
        liveCwd = await api.getPaneCwd(id);
      } catch {
        /* the spec's own cwd stands */
      }
    }
    // From the model: a workspace never shown this run has no live panes.
    const wsId = this.panelWorkspace(id);
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    if (!ws) return false;
    const isActive = ws.id === this.activeId;
    // Captured before the panel is removed: once the pane is gone so is its spec.
    const closedSpec = findPanelSpec(ws, id);
    const wtPath = closedSpec?.worktree_path ?? "";
    const canvas = this.canvases.get(ws.id);
    const area = canvas?.areaSize() ?? measureArea(this.host);
    const at = panelList(ws).find((p) => p.spec.id === id);
    const { removed, replacement: replacementPanel } = removePanelKeepingOne(
      ws,
      id,
      () => newPane(this.resolveShell(this.shells[0]?.name ?? "")),
      canvas?.viewportCenterWorld() ?? { x: area.w / 2, y: area.h / 2 },
      area,
    );
    if (!removed) return false;
    if (replacementPanel) noteFilled(ws);
    const cache = this.paneCaches.get(ws.id)!;
    const pane = cache.get(id);
    if (pane instanceof TerminalPane && closedSpec && !quiet) {
      // Kept for "Reopen closed pane": write the scrollback out now, kill the
      // PTY but leave the scrollback file and agent session for the grace
      // period. `forgetClosed` deletes them when the entry leaves the stack.
      const rect = pane.chatOn && at ? { x: at.x, y: at.y, w: at.w, h: at.h } : undefined;
      pane.dispose(false);
      this.forgetClosed(
        this.closedStack.push({ spec: { ...closedSpec, cwd: liveCwd ?? closedSpec.cwd }, closedAt: Date.now(), rect }),
      );
    } else if (pane) {
      // Permanent: nothing to bring back, so any persisted state goes now.
      pane.dispose(true);
    } else {
      // A panel of a workspace never shown this run has no pane to dispose.
      void api.deleteScrollback(id).catch(() => {});
      void api.clearAgentSession(id).catch(() => {});
    }
    cache.delete(id);
    this.paneStatus.delete(id);
    this.forgetInbox(id);
    this.forgetViewer(id);

    if (replacementPanel && !this.hydrated.has(ws.id)) {
      // Never shown this run: its pane is built with the rest on first show.
      this.renderWorkspace(ws);
    } else if (replacementPanel) {
      // The workspace would be empty; the replacement is already a panel, so
      // there is always something to look at.
      const spec = replacementPanel.spec;
      const replacement = this.createPane(spec);
      cache.set(spec.id, replacement);
      this.renderWorkspace(ws);
      // The panel list is already mutated: a failed spawn must not skip the
      // save and the worktree offer below (the pane shows the error itself).
      try {
        await replacement.spawn();
        if (isActive) replacement.focus();
      } catch (e) {
        console.error("replacement pane spawn failed", e);
      }
    } else {
      if (isActive) this.focusedPaneId = null;
      this.renderWorkspace(ws);
      const nextId = readingOrder(ws)[0]?.id;
      if (nextId && isActive) cache.get(nextId)?.focus();
    }
    this.persistDebounced();

    // The pane is fully closed at this point (PTY killed, tree updated,
    // focus settled) regardless of what happens below. Offer to remove its
    // git worktree now that dispose(true) has released any OS-level lock on
    // the worktree directory (important on Windows). A removal failure here
    // must never be surfaced as a close failure.
    if (wtPath && !quiet) {
      await this.offerWorktreeRemoval(wtPath);
    }
    return true;
  }

  /// Every live editor pane, in every workspace — hidden workspaces keep
  /// their panes alive, and their unsaved edits with them.
  private allEditors(): EditorPane[] {
    const out: EditorPane[] = [];
    for (const cache of this.paneCaches.values()) {
      for (const pane of cache.values()) if (pane instanceof EditorPane) out.push(pane);
    }
    return out;
  }

  /// Hand every memo's pending (debounced) text to its spec now, so the save
  /// that follows carries it. Synchronous: `onChange` updates the config.
  flushNotes(): void {
    for (const cache of this.paneCaches.values()) {
      for (const pane of cache.values()) if (pane instanceof NotePane) pane.flush();
    }
  }

  /// Write every editor draft still waiting in its debounce, now.
  async flushDrafts(): Promise<void> {
    this.flushNotes();
    await Promise.all(this.allEditors().map((e) => e.flushDraft()));
  }

  /// Any unsaved editor anywhere (the `beforeunload` check).
  hasUnsavedEditors(): boolean {
    return this.allEditors().some((e) => e.isDirty());
  }

  /// The close guard for several editors at once (a workspace, the window):
  /// one prompt listing every unsaved file (closeGuard.closePlan). A single
  /// dirty editor asks with its own prompt. Resolves true to go ahead.
  /// `cold` lists drafts of editor panes that were never mounted (a
  /// workspace deleted before it was opened): listed as unsaved, never
  /// savable from here.
  private async confirmCloseEditors(editors: EditorPane[], cold: Closable[] = []): Promise<boolean> {
    const plan = closePlan([
      // `hasPath` here means "Save can protect it" (a pending recovered
      // draft cannot be saved from a close prompt).
      ...editors.map((e) => ({ name: e.displayName(), dirty: e.isDirty(), hasPath: e.canSaveOnClose() })),
      ...cold,
    ]);
    if (plan.kind === "close") return true;
    const dirty = editors.filter((e) => e.isDirty());
    if (dirty.length === 1 && cold.length === 0) return dirty[0].canClose();
    const labels: Record<CloseChoice, string> = {
      save: t("editor.saveAll"),
      discard: t("editor.dontSave"),
      cancel: t("dialog.cancel"),
    };
    const ans = await askChoice(
      t("editor.closePromptMany").replace("{n}", String(plan.names.length)),
      plan.names.join("\n"),
      plan.choices.map((id) => ({ id, label: labels[id], primary: id === "save" })),
    );
    const answer = (ans?.id as CloseChoice | undefined) ?? null;
    if (answer !== "save") return closeResult(answer);
    const saved: boolean[] = [];
    for (const e of dirty) {
      const ok = await e.save();
      saved.push(ok);
      // Stop at the first save that did not land (a conflict the user
      // cancelled, a permission error): nothing closes, so asking about the
      // rest would only be noise.
      if (!ok) break;
    }
    return closeResult(answer, saved);
  }

  /// Drafts of the editor panes in workspace `wsId`'s layout, read without
  /// mounting anything (for a workspace that was never opened).
  private async coldDrafts(wsId: number): Promise<{ paneId: Uuid; entry: Closable }[]> {
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    if (!ws) return [];
    const out: { paneId: Uuid; entry: Closable }[] = [];
    for (const spec of panelSpecs(ws)) {
      if (spec.pane_kind !== "editor") continue;
      const entry = coldDraftEntry(await api.loadEditorDraft(spec.id).catch(() => ""));
      if (entry) out.push({ paneId: spec.id, entry });
    }
    return out;
  }

  /// Startup sweep: delete drafts whose pane id exists nowhere in the config
  /// (closed before its draft was looked for, or the config edited by hand).
  /// A draft of any pane still in the config — opened or not — survives.
  private async sweepOrphanDrafts(): Promise<void> {
    const ids = await api.listEditorDrafts().catch(() => [] as Uuid[]);
    const live = this.config.workspaces.flatMap((w) => panelSpecs(w).map((p) => p.id));
    for (const id of orphanDraftIds(ids, live)) {
      await api.deleteEditorDraft(id).catch(() => {});
    }
  }

  /// The app is quitting (main.ts's `ymux://quit-requested` listener —
  /// closing the window only hides it to the tray). Every editor in
  /// every workspace is asked about, once. On a go-ahead, the drafts of
  /// buffers the user chose not to save are dropped, so the next launch does
  /// not offer back edits that were explicitly discarded.
  async confirmCloseAll(): Promise<boolean> {
    const editors = this.allEditors();
    if (!(await this.confirmCloseEditors(editors))) return false;
    await Promise.all(editors.filter((e) => e.isDirty()).map((e) => e.discardDraft()));
    return true;
  }

  /// Offer to remove the git worktree at `wtPath`, through the git pane's
  /// removal flow (src/git/worktreeFlow.ts): one confirmation that lists what
  /// goes with it, `--force` only when the listed changes demand it, and a
  /// failure shown rather than retried with `--force`. (This used to force on
  /// *any* failure — on Windows that includes a directory still in use.)
  /// Never throws: cleanup must not fail the pane close / workspace delete
  /// that triggered it.
  private async offerWorktreeRemoval(wtPath: string): Promise<void> {
    let entry;
    try {
      // Asked from inside it, the worktree itself is the `current` entry —
      // the comparison is done in Rust (rule 15).
      entry = (await gitApi.worktrees(wtPath)).find((w) => w.current);
    } catch (e) {
      // Already gone, or no longer a repository: nothing to remove.
      console.warn("worktree lookup failed", wtPath, e);
      return;
    }
    if (!entry) return;
    try {
      // The pane that showed it is closing, so it is not "shown" any more.
      await removeWorktreeFlow({ ...entry, current: false }, () => this.livePanes());
    } catch (e) {
      console.error("worktree remove failed", e);
    }
  }

  /// Every live pane in every workspace (the ones with a pane object — a
  /// workspace never opened this session has nothing running), with the
  /// directory or file it works in: a terminal's live OSC 7 cwd (else its
  /// stored one), a files or git pane's folder, an editor's file. Browser
  /// panes have none. Paths are raw — the worktree check compares them in
  /// Rust (rule 15).
  async livePanes(): Promise<LivePane[]> {
    const out: LivePane[] = [];
    for (const [wsId, cache] of this.paneCaches) {
      const ws = this.config.workspaces.find((w) => w.id === wsId);
      if (!ws) continue;
      for (const id of cache.keys()) {
        const spec = findPanelSpec(ws, id);
        if (!spec) continue;
        const kind = spec.pane_kind ?? "terminal";
        let path: string | null = null;
        if (kind === "terminal") path = (await api.getPaneCwd(id).catch(() => null)) ?? spec.cwd ?? null;
        else if (kind === "files" || kind === "git") path = spec.cwd ?? null;
        else if (kind === "editor" || kind === "image") path = spec.file_path || null;
        if (path) out.push({ label: `${ws.name}: ${this.tabLabelFor(id)}`, path });
      }
    }
    return out;
  }

  /// Fullscreen / restore the focused panel (`Ctrl+Shift+Z`, the panel bar's
  /// button): it fills the canvas area and every other panel is hidden. Runtime
  /// only; the canvas owns the state.
  toggleFullscreenFocused(): void {
    const canvas = this.canvases.get(this.activeId);
    const id = this.activePaneId();
    if (!canvas || !id) return;
    canvas.setFullscreen(canvas.fullscreenId() === id ? null : id);
    // Who takes part in broadcast follows what is on screen.
    this.paintAllFlags(this.activeId);
    this.paneCaches.get(this.activeId)?.get(id)?.focus();
  }

  /// Returns the current display title of the focused pane, or null if there
  /// is no focus or no custom title set. Used to pre-fill the rename prompt.
  getFocusedTitle(): string | null {
    const id = this.activePaneId();
    if (!id) return null;
    return this.getPaneSpec(id)?.title ?? null;
  }

  /// Rename the focused pane. Passing an empty string clears the title so the
  /// default rendering (shell name) is used.
  renameFocused(title: string): void {
    const id = this.activePaneId();
    if (!id) return;
    const trimmed = title.trim();
    this.updatePaneSpec(id, (p) => {
      p.title = trimmed.length > 0 ? trimmed : null;
    });
    const pane = this.paneCaches.get(this.activeId)?.get(id);
    (pane as { setTitle?: (t: string | null) => void } | undefined)?.setTitle?.(
      trimmed.length > 0 ? trimmed : null,
    );
    this.refreshTabChrome();
  }

  getWorkspaceName(wsId: number): string | null {
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    return ws?.name ?? null;
  }

  renameWorkspace(wsId: number, name: string): void {
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    if (!ws) return;
    const trimmed = name.trim();
    ws.name = trimmed.length > 0 ? trimmed : `workspace-${wsId}`;
    this.persistDebounced();
  }

  /// Request the focused pane to toggle its scrollback search bar. Only
  /// TerminalPane exposes this; for non-terminal panes the call is a no-op.
  toggleSearchOnFocused(): void {
    const id = this.activePaneId();
    if (!id) return;
    const pane = this.paneCaches.get(this.activeId)?.get(id);
    (pane as { toggleSearch?: () => void } | undefined)?.toggleSearch?.();
  }

  /// Swap the focused panel's rectangle with the previous / next panel in
  /// reading order (wrapping at both ends). Ids, cache entries, DOM elements
  /// and PTYs are preserved, so terminal scrollback survives and focus stays
  /// on the same pane.
  swapFocused(delta: 1 | -1): void {
    const ws = this.active;
    const canvas = this.canvases.get(ws.id);
    const split = canvas?.isSplit() === true;
    const list = split ? canvas.tileOrder().map((id) => ({ id })) : readingOrder(ws);
    if (list.length < 2) return;
    const focusId = this.focusedPaneId ?? list[0].id;
    const idx = list.findIndex((p) => p.id === focusId);
    if (idx < 0) return;
    const targetId = list[(idx + delta + list.length) % list.length].id;
    if (targetId === focusId) return;
    if (split) {
      // Split layout: the tiles trade places in the tree; panel rects stay.
      canvas.swapTiles(focusId, targetId);
      this.paneCaches.get(ws.id)?.get(focusId)?.focus();
      this.persistDebounced();
      return;
    }
    if (!swapPanelRects(ws, focusId, targetId)) return;
    this.renderWorkspace(ws);
    // Each terminal must take its new rect's size, not keep its cached box.
    this.canvases.get(ws.id)?.refitPanels([focusId, targetId]);
    // Same id → element is reused with its focus state; re-assert to be safe.
    this.paneCaches.get(ws.id)?.get(focusId)?.focus();
    this.persistDebounced();
  }

  /// Enable/disable bell-completion notifications and persist the choice.
  setNotifyOnBell(enabled: boolean): void {
    this.config.notify_on_bell = enabled;
    this.persistDebounced();
  }

  get notifyOnBell(): boolean {
    return this.config.notify_on_bell;
  }

  /// Enable/disable persisting terminal scrollback to disk and persist the choice.
  setPersistScrollback(enabled: boolean): void {
    this.config.persist_scrollback = enabled;
    this.persistDebounced();
  }

  get persistScrollback(): boolean {
    return this.config.persist_scrollback;
  }

  /// Enable/disable the bottom-anchored prompt and persist the choice. Applies
  /// to every live terminal in every workspace at once, for the same reason
  /// `setFontSize` does: hidden workspaces keep their panes alive.
  setBottomAnchor(enabled: boolean): void {
    this.config.bottom_anchor = enabled;
    for (const cache of this.paneCaches.values()) {
      for (const pane of cache.values()) {
        if (pane instanceof TerminalPane) pane.refreshBottomAnchor();
      }
    }
    this.persistDebounced();
  }

  /// Warn when the agents' files pass this many GB (0 = off).
  get storageAlertGb(): number {
    return this.config.storage_alert_gb ?? 30;
  }

  setStorageAlertGb(gb: number): void {
    const off = this.storageAlertGb === 0;
    this.config.storage_alert_gb = Number.isFinite(gb) ? Math.min(Math.max(Math.round(gb), 0), 100000) : 30;
    this.persistDebounced();
    window.dispatchEvent(new Event("ymux:storage-alert"));
    // Nothing was measured while it was off.
    if (off && this.storageAlertGb > 0) void storageApi.total(true).catch((e) => console.warn("storage:", e));
  }

  /// Show/hide the canvas minimap on every workspace canvas and persist it.
  setCanvasMinimap(on: boolean): void {
    this.config.canvas_minimap = on;
    this.persistDebounced();
    for (const canvas of this.canvases.values()) canvas.refreshMinimap();
  }

  /// Canvas colour settings (`canvas_bg` / `canvas_grid` / `canvas_grid_color` /
  /// `canvas_shadow`): saved and applied to every canvas at once.
  setCanvasSettings(patch: Partial<Pick<Config, "canvas_bg" | "canvas_grid" | "canvas_grid_color" | "canvas_shadow">>): void {
    Object.assign(this.config, patch);
    this.persistDebounced();
    for (const canvas of this.canvases.values()) canvas.refreshSurface();
  }

  /// Settings -> General -> Appearance: saved, then applied live (terminals,
  /// editors and canvases follow through onAppearanceChange).
  setAppearance(value: Appearance): void {
    this.config.appearance = value;
    this.persistDebounced();
    applyAppearance(value);
  }

  get appearance(): Appearance {
    return normalizeAppearance(this.config.appearance);
  }

  /// Layout mode of workspaces with no choice of their own (Settings -> Canvas).
  setDefaultLayoutMode(mode: "canvas" | "split"): void {
    this.config.default_layout_mode = mode;
    this.persistDebounced();
    for (const canvas of this.canvases.values()) canvas.refreshMode();
  }

  /// Toggle the active workspace between the free canvas and the split layout.
  toggleSplitLayout(): void {
    this.canvases.get(this.activeId)?.toggleMode();
  }

  /// Enter the keyboard arrange mode for `id` (default: the active panel).
  startArrange(kind: "arrange" | "link", id: Uuid | null = this.activePaneId()): void {
    if (id) this.arrange.start(id, kind);
  }

  get canvasSettings(): Readonly<Config> {
    return this.config;
  }

  get bottomAnchor(): boolean {
    return this.config.bottom_anchor;
  }

  /// Directory new worktrees are created under (see `openWorktreePane`).
  get worktreeBaseDir(): string {
    return this.config.worktree_base_dir;
  }

  /// Keeps the agents' status and tool clocks (`agentClocks`) current. Called
  /// from `applyAgents` with the snapshot being replaced and the one replacing
  /// it. (Link turn ends come from `claudeTurnEnds`, also called in `applyAgents`.)
  private noteAgentTransitions(prev: AgentSnapshot, next: AgentSnapshot): void {
    const ids = new Set([...Object.keys(prev), ...Object.keys(next)]);
    for (const id of ids) {
      this.agentClocks.track(id, next[id]?.lead?.status ?? null, next[id]?.lead?.tool ?? null);
    }
  }

  get agents(): AgentSnapshot {
    return this._agents;
  }

  // ── Prompt queue ──────────────────────────────────────────────────────────
  // Prompts lined up for a pane's agent go out one per finished turn. The
  // decision is promptQueue.ts's; this is the paste, the Enter and the views.

  queuedCount(paneId: Uuid): number {
    return this.promptQueues.count(paneId);
  }

  /// What the remote server's commands may use (`src/remote/remoteOps.ts`).
  /// Nothing here focuses a pane or switches workspace; a pane of a workspace
  /// never visited has no TerminalPane (`terminal` is null: the ops answer
  /// "gone" rather than hydrating it).
  remoteHost(): RemoteHost {
    // Once: a second set of menu ids would orphan the phone's.
    return (this.remoteHostMemo ??= this.buildRemoteHost());
  }

  private buildRemoteHost(): RemoteHost {
    const term = (id: Uuid): TerminalPane | null => {
      const p = this.findPaneById(id);
      return p instanceof TerminalPane ? p : null;
    };
    const menus = new MenuIds();
    // Seed the status generations from the snapshot already here, and keep
    // them current from `applyAgents`.
    menus.observeAgents(this._agents);
    this.remoteMenus = menus;
    /// The list input. Read-only unless `asked` is given: then it is an
    /// evaluation, which records the pane's dialog sightings and reported
    /// statuses (the only writer of `remoteDialogs` and `remoteClock`).
    const inputOf = (asked?: Set<Uuid>): RemoteListInput => {
      const now = Date.now();
      return {
        workspaces: this.config.workspaces.map((ws) => ({
          label: formatWorkspaceLabel(ws.id, ws.name ?? null, this.workspacePosition(ws.id)),
          panes: panelSpecs(ws),
        })),
        agents: this.pageAgents(),
        paneStatus: (id) => this.paneStatus.get(id),
        title: (id) => this.tabLabelFor(id),
        // The age of the status the phone is shown. A hook agent's first
        // sighting takes the agent clock's time for that status.
        since: (id, status) =>
          asked
            ? this.remoteClock.observe(
                id,
                status,
                this._agents[id]?.lead?.source === "hook" ? this.agentClocks.statusSince(id) : null,
              )
            : this.remoteClock.read(id, status),
        dialog: (id) => {
          if (asked) {
            asked.add(id);
            this.remoteDialogs.observe(id, this.rawDialog(id, now), now);
          }
          return this.remoteDialogs.stable(id);
        },
        queued: (id) => this.promptQueues.count(id),
        account: (id) => this.accountBadgeOnly(id),
        live: (id) => term(id) !== null,
        links: (id) => this.linkSummary(id),
      };
    };
    return {
      menus,
      inputGen: (id) => inputGeneration(id),
      agentKey: (id) => agentKey(this._agents[id]?.lead),
      agentKind: (id) => this._agents[id]?.lead?.kind ?? null,
      listInput: () => inputOf(),
      observe: () => {
        const asked = new Set<Uuid>();
        const list = buildPaneList(inputOf(asked));
        const ids = list.map((p) => p.pane);
        this.remoteClock.retainOnly(ids);
        this.remoteDialogs.retainOnly(ids);
        // The screen is no evidence for a pane whose status did not ask for
        // it: when it asks again it starts from nothing.
        for (const id of ids) if (!asked.has(id)) this.remoteDialogs.forget(id);
        return list;
      },
      // Typed without Enter, so it must still count as input submitted (never
      // as a focus: that would leave the pane idle for the rest of the turn).
      answered: (id) => {
        const p = term(id);
        if (p) this.noteAnswer(id, p);
      },
      terminal: term,
      phase: (id) =>
        this.newTurnAfterStop(id)
          ? "working"
          : remotePhase(this.pageLead(id), this.paneStatus.get(id) ?? "idle", () =>
              this.remoteDialogs.stable(id),
            ),
      userQueued: (id) => this.promptQueues.userCount(id),
      delivering: (id) => this.promptQueues.holds(id, null) === "pending" || this.sending(id),
      enqueue: (id, text) => {
        if (this.promptQueues.add(id, text) < 0) return false;
        this.emitUserInput(id);
        this.queueChanged(id);
        return true;
      },
      send: async (id, text, notAfterMs, attachments) => {
        // Into a running turn it starts none (the links' read floor stays).
        this.emitUserInput(id, this.remoteHost().phase(id) !== "working");
        // A chat message sits unsent in the input, or a command is going in:
        // not behind it.
        if (this.chatUnsent.has(id) || this.modelBusy.has(id) || this.modelStuck(id)) return "waiting";
        this.promptBusy.add(id);
        try {
          const r = await this.sendToPane(id, text, true, undefined, { from: null, kind: "prompt" }, false, notAfterMs, attachments);
          // Left in the input with no Enter: nothing may be pasted behind it.
          if (r === "pasted") this.modelUnsent.set(id, Date.now());
          return r;
        } finally {
          this.promptBusy.delete(id);
        }
      },
      linkStart: (id, text) => {
        const r = this.startLinkChain(id, text);
        return r === "full" || r === "empty" ? "failed" : r;
      },
      linkStop: (id) => this.stopLinkChainsOf(id),
      models: (id) => this.modelsFor(id),
      setModel: (id, change, deadlineMs) => this.changeModel(id, change, deadlineMs),
      subagents: (id) => this.subagentsFor(id),
      usage: () => this.usageForPhone(),
      commands: (id) => this.commandsFor(id),
      // No agent installed is the one reason a bare shell at its prompt has.
      terminals: () =>
        buildTerminalList(inputOf(), this.managerPane, (id) => {
          const row = this.startChatRowOf(id, true, []);
          return row.kind === "disabled" && row.reason === "noAgent";
        }),
      startable: () => this.startableAgents(),
      startAgent: (id, agent, deadlineMs) => this.startAgentFor(id, agent, deadlineMs),
      restoredPrompt: async (id, deadlineMs) => (await this.restoredAfterStop(id, deadlineMs)) !== null,
      managerState: () => {
        const run = managerRunState();
        const up = run.state === "on" || run.state === "starting";
        return {
          state: run.state,
          pane: up ? (this.managerPane ?? "") : "",
          agent: this.managerAgentId() === "codex" ? "codex" : "claude",
          error: run.error,
        };
      },
      managerStart: async (resume) => {
        const b = beginStart(this, { resume });
        if (b.status === "starting") {
          // The outcome is the state's to report; never an unhandled rejection.
          b.done.catch((e) => console.warn("manager start failed:", e));
          return (await b.ready) === "no_root" ? "no_root" : "starting";
        }
        return b.status === "already" ? "already" : "tracking";
      },
      managerStop: async () => {
        const s = beginStop(this);
        // `off` only once the pane and its PTY are gone.
        const ended = await s.done.catch(() => false);
        return !ended ? "failed" : s.had ? "stopped" : "none";
      },
      managerStopAll: () => {
        const state = managerRunState().state;
        // A start still pending is cancelled (a stop undoes it).
        if (state === "starting") beginStop(this).done.catch((e) => console.warn("manager stop failed:", e));
        const chains = this.interruptManager();
        return state === "starting" || state === "on" || chains ? "stopped" : "none";
      },
    };
  }

  // ---- Chat view (experimental, src/chat) ------------------------------

  private menuPending(paneId: Uuid): boolean {
    const p = this.findPaneById(paneId);
    // The agent's own status, before any screen rule, needs no key hint.
    const waiting = this.pageLead(paneId)?.status === "waiting";
    return p instanceof TerminalPane && menuIsPending(p.screenText(MAX_PEEK_LINES), p.lastSentText ?? undefined, waiting);
  }

  private modelStuck(paneId: Uuid): boolean {
    const at = this.modelUnsent.get(paneId);
    if (at === undefined) return false;
    const p = this.findPaneById(paneId);
    // An empty box holds nothing a paste could be glued to.
    const typedSince = p instanceof TerminalPane && p.userInputAt !== null && p.userInputAt > at;
    if (!typedSince && !(p instanceof TerminalPane && p.inputBoxText() === "")) return true;
    this.modelUnsent.delete(paneId);
    return false;
  }

  private async modelsFor(paneId: Uuid): Promise<ModelState | null> {
    const kind = this._agents[paneId]?.lead?.kind;
    if (!kind || !isChatAgent(kind)) return null;
    const state = await chatApi.models(paneId, kind);
    const p = this.findPaneById(paneId);
    const screen = p instanceof TerminalPane ? p.screenText(MODEL_HISTORY_ROWS) : [];
    return state && withScreenModel(state, screen);
  }

  private async commandsFor(paneId: Uuid): Promise<ChatCommand[]> {
    const kind = this._agents[paneId]?.lead?.kind;
    if (!kind || !isChatAgent(kind)) return [];
    return chatApi.commands(paneId, kind).catch((e) => {
      console.warn("agent_chat_commands failed:", describeError(e));
      return [];
    });
  }

  private async subagentsFor(paneId: Uuid): Promise<ChatSubagent[]> {
    const listed = await chatApi.subagents(paneId).catch((e) => {
      console.warn("agent_chat_subagents failed:", describeError(e));
      return null;
    });
    // The snapshot as it is now, after the read.
    const agents = this._agents[paneId];
    return mergeSubagents(listed, agents?.lead?.kind ?? null, agents?.subagents ?? [], this.interrupted.has(paneId));
  }

  /// The agent redraws a stopped prompt into its box a little later: it, or null.
  private async restoredAfterStop(paneId: Uuid, deadlineMs?: number): Promise<string | null> {
    const started = Date.now();
    for (let i = 0; i < 10 && mayPoll(started, deadlineMs); i++) {
      await new Promise<void>((done) => setTimeout(done, 150));
      const p = this.findPaneById(paneId);
      if (!(p instanceof TerminalPane)) continue;
      const box = p.inputBoxText();
      if (box !== null && isRestoredPrompt(box, p.lastSentText)) return p.lastSentText;
    }
    return null;
  }

  /// Type the CLI's own model / effort command. `deadlineMs`: a phone's (no
  /// Enter in its last 1.5 s, and nothing left that only the chat view clears).
  private async changeModel(paneId: Uuid, change: ModelChange, deadlineMs?: number): Promise<ModelOutcome | "confirm"> {
    const found = this.findPaneById(paneId);
    const kind = this._agents[paneId]?.lead?.kind;
    const p = found instanceof TerminalPane ? found : null;
    if (!kind || !p) return "no-agent";
    if (this.modelBusy.has(paneId) || this.promptBusy.has(paneId) || this.sending(paneId)) return "busy";
    if (this.remoteHost().phase(paneId) !== "ready") return "busy";
    const held = this.promptQueues.holds(paneId, p.userInputAt);
    if (held === "pending") return "busy";
    if (this.linkSummary(paneId).active) return "linked";
    // Anything left in the box would be submitted along with the command.
    if (
      held === "unsent" ||
      this.chatUnsent.has(paneId) ||
      this.modelStuck(paneId) ||
      hasDraft(paneId) ||
      this.menuPending(paneId) ||
      p.screenBlock() !== null
    ) {
      return "blocked";
    }
    // After a Stop the box must be readable: `sendToPane` then clears our own
    // restored prompt, and refuses any other text.
    if (afterStop(paneId) && p.inputBoxText() === null) {
      return "blocked";
    }
    const command = modelCommand(kind, change);
    if (!command) return "failed";
    const enterBy = deadlineMs === undefined ? undefined : deadlineMs - 1500;
    // The command is no prompt: keep the echo the screen checks know.
    const echo = p.lastSentText;
    this.modelBusy.add(paneId);
    try {
      p.holdStatus();
      const r = await this.sendToPane(paneId, command, true, kind, undefined, false, enterBy, undefined, true, true);
      // Left unsent by a phone. Not `chatUnsent`: with the chat view off
      // nothing would ever clear it.
      if (r === "pasted" && deadlineMs !== undefined) {
        // `clearCancelled` knows our text by `lastSentText`; never over a dialog.
        if (this.menuPending(paneId) || p.screenBlock() !== null || !(await this.clearCancelled(paneId, p, deadlineMs))) {
          this.modelUnsent.set(paneId, Date.now());
        }
        return "blocked";
      }
      if (p.lastSentText === command) p.lastSentText = echo;
      if (r === "sent") {
        // Claude may answer "Switch model?": then nothing has changed yet,
        // and the question is the user's.
        const started = Date.now();
        for (let i = 0; kind === "claude" && i < 6 && mayPoll(started, deadlineMs); i++) {
          await new Promise<void>((done) => setTimeout(done, 250));
          if (this.menuPending(paneId)) return "confirm";
        }
        return "sent";
      }
      if (r === "pasted") {
        this.chatUnsent.add(paneId);
        return "blocked";
      }
      if (r === "gone") return "no-agent";
      return r === "failed" ? "failed" : "blocked";
    } finally {
      if (p.lastSentText === command) p.lastSentText = echo;
      this.modelBusy.delete(paneId);
    }
  }

  /// A shared hotkey, sent the way the chat sends a message. Null = no agent.
  private sendHotKeyPrompt(paneId: Uuid, text: string): Promise<SendOutcome> | null {
    const host = this.chatHostFor(paneId);
    if (host.agent() === null) return null;
    return host.send(text, []).then((r) => {
      const p = this.findPaneById(paneId);
      // `chatUnsent` is only cleared by the chat view; without one, watch the
      // box instead, or the pane's prompts would stay blocked.
      if (r === "typed" && !(p instanceof TerminalPane && p.chatOn)) {
        this.chatUnsent.delete(paneId);
        this.modelUnsent.set(paneId, Date.now());
      }
      return r;
    });
  }

  /// What the chat view of `paneId` may use: the phone's own operations on the
  /// one shared host, and the desktop's reader of the pane's transcript.
  chatHostFor(paneId: Uuid): ChatHost {
    const host = this.remoteHost();
    const pane = (): TerminalPane | null => {
      const p = this.findPaneById(paneId);
      return p instanceof TerminalPane ? p : null;
    };
    const menuOpen = (): boolean => this.menuPending(paneId);
    return {
      models: () => this.modelsFor(paneId),
      setModel: async (change) => {
        const r = await this.changeModel(paneId, change);
        return r === "confirm" ? "blocked" : r;
      },
      commands: () => this.commandsFor(paneId),
      hotkeys: () => ({ shared: sharedHotkeys().map(sharedAsDef), own: this.getPaneSpec(paneId)?.hotkeys ?? [] }),
      manageHotkeys: () => pane()?.openHotKeys(),
      read: (pos, sub) => chatApi.read(paneId, pos, sub),
      detail: (conv, id, sub) => chatApi.detail(paneId, conv, id, sub),
      picture: (conv, id, sub) => chatApi.image(paneId, conv, id, sub),
      subagents: () => this.subagentsFor(paneId),
      sessions: () => chatApi.sessions(paneId),
      agent: () => this._agents[paneId]?.lead?.kind ?? null,
      phase: () => host.phase(paneId),
      workingSince: () => this.remoteClock.read(paneId, "working"),
      queueDelivered: () => this.queueSent.get(paneId) ?? null,
      peek: (lines) => {
        const { form, fill: fillOk, ...r } = peek(host, paneId, lines);
        const rows = pane()?.screenText(MAX_PEEK_LINES) ?? [];
        if (r.menu.length > 0 && menuOpen()) {
          const details = optionDetails(rows);
          const menu = r.menu.map((o, i) => (details[i] ? { ...o, detail: details[i] } : o));
          return { ...r, menu, dialog: [], ...(form ? { form } : {}), ...(fillOk ? { fill: fillOk } : {}) };
        }
        const dialog = dialogRows(rows, host.phase(paneId) === "waiting");
        if (r.menu.length > 0) return { ...r, menu: [], menu_id: "", question: [], dialog };
        return { ...r, ...(form ? { form } : {}), ...(fillOk ? { fill: fillOk } : {}), dialog };
      },
      answer: (n, label, menuId) => (menuOpen() ? answer(host, paneId, n, label, menuId) : "stale"),
      formStep: (action, menuId) => (menuOpen() ? formStep(host, paneId, action, menuId) : "stale"),
      fill: async (text, menuId) => (menuOpen() ? fillForm(host, paneId, text, menuId) : "stale"),
      interrupt: async () => {
        const delivery = this.deliveries.get(paneId);
        if (delivery && !delivery.ended) {
          delivery.stopped = true;
          await delivery.done;
          // No Enter went out: only an earlier turn can be left to stop.
          if (delivery.enteredAt === null) {
            if (delivery.working && !delivery.escaped) interrupt(host, paneId);
            this.emitUserInput(paneId);
            return { restored: delivery.restored };
          }
        }
        if (delivery?.enteredAt) await this.promptTaken(paneId, delivery.enteredAt, delivery.working);
        // Stopping the agent takes it out of a link chain, as Escape typed in
        // the terminal does.
        if (interrupt(host, paneId) !== "sent") return { restored: null };
        this.emitUserInput(paneId);
        return { restored: await this.restoredAfterStop(paneId) };
      },
      send: async (text, attachments) => {
        // An earlier message sits unsent in the agent's input: another one
        // would be pasted behind it and both submitted as one.
        if (this.chatUnsent.has(paneId) || this.modelStuck(paneId)) return "blocked";
        const split = splitAttachments(attachments);
        if (!split) return "failed";
        // The phone's send, but silent; its raw answer tells "pasted" apart.
        const sent: { raw: string | null } = { raw: null };
        const quiet: RemoteHost = {
          ...host,
          send: async (id, body, notAfterMs, files) => {
            this.emitUserInput(id, host.phase(id) !== "working");
            const r = await this.sendToPane(id, body, true, undefined, { from: null, kind: "prompt" }, false, notAfterMs, files, true);
            sent.raw = r;
            return r;
          },
        };
        this.promptBusy.add(paneId);
        const earlier = this.deliveries.get(paneId);
        let cancelled = false;
        const result = await (async () => {
          // A model change is being typed: wait it out, then look again.
          if (this.modelBusy.has(paneId)) {
            // A Stop during the wait means this message.
            const waiting = newDelivery();
            this.deliveries.set(paneId, waiting);
            try {
              for (let i = 0; i < MODEL_WAIT_STEPS && this.modelBusy.has(paneId) && !waiting.stopped; i++) {
                await new Promise<void>((done) => setTimeout(done, 100));
              }
              if (waiting.stopped) {
                waiting.restored = text;
                cancelled = true;
                return null;
              }
            } finally {
              waiting.end();
            }
            const p = pane();
            if (this.modelBusy.has(paneId) || this.chatUnsent.has(paneId) || hasDraft(paneId)) return null;
            if (menuOpen() || (p !== null && p.screenBlock() !== null)) return null;
          }
          return prompt(quiet, paneId, text, true, undefined, Date.now, split[0], split[1]);
        })().finally(() => this.promptBusy.delete(paneId));
        // This send's own delivery, not one an earlier Stop cancelled.
        const delivery = this.deliveries.get(paneId);
        if (cancelled || (delivery !== earlier && delivery !== undefined && delivery.restored !== null)) return "stopped";
        if (result === null) return "blocked";
        const outcome = chatSendOutcome(result, sent.raw);
        if (outcome === "typed") this.chatUnsent.add(paneId);
        return outcome;
      },
      queue: () => this.promptQueues.list(paneId),
      unqueue: (index) => this.removeQueued(paneId, index),
      pasteImage: () => api.pasteClipboardImage(),
      pickFiles: () => chatApi.pickFiles(),
      showTerminal: () => {
        this.setViewMode(paneId, "terminal");
        pane()?.focus();
      },
      openFile: (path) => void this.openFileFromChat(paneId, path),
      openUrl: (url) => void api.openUrl(url).catch((e) => console.warn("openUrl failed:", describeError(e))),
      copy: (text) => navigator.clipboard.writeText(text),
      onChange: (cb) => {
        const offs = [
          this.onTreeChange(cb),
          this.onRemoteWake(cb),
          paneEvents.subscribe("agent-turn-ended", (e) => {
            if (e.paneId === paneId) cb();
          }),
        ];
        this.queueListeners.add(cb);
        return () => {
          this.queueListeners.delete(cb);
          for (const off of offs) off();
        };
      },
    };
  }

  private async openFileFromChat(paneId: Uuid, text: string): Promise<void> {
    const cwd = (await api.getPaneCwd(paneId).catch(() => null)) || this.getPaneSpec(paneId)?.cwd || null;
    const open = await chatOpenTarget(text, async (p) => (await api.resolvePaths([p], cwd))[0]);
    if (open.kind === "missing") {
      showToast(fill(t("chat.fileMissing"), { path: text.slice(0, 200) }));
      return;
    }
    const reveal = (): void => void fsApi.reveal(open.path).catch((e) => console.warn("reveal failed:", describeError(e)));
    if (open.kind === "editor") await this.openFileInViewerTab(open.path, paneId);
    else if (open.kind === "reveal") reveal();
    // The image panel hands what it cannot draw to the OS app: check first.
    else await fsApi.readImage(open.path).then(() => this.openImageViewer(open.path, paneId), reveal);
  }

  /// The panel's chat / terminal toggle: null when the panel has none.
  chatToggle(paneId: Uuid): { on: boolean } | null {
    const state = this.chatStates.get(paneId);
    return state ? { on: state === "on" } : null;
  }

  toggleChatView(paneId: Uuid | null = this.activePaneId()): void {
    if (!paneId) return;
    const pane = this.findPaneById(paneId);
    const state = this.chatToggle(paneId);
    if (!(pane instanceof TerminalPane) || !state) return;
    this.setViewMode(paneId, toggledViewMode(state.on ? "chat" : "terminal"));
    pane.focus();
  }

  private setViewMode(paneId: Uuid, mode: "chat" | "terminal"): void {
    const lead = this._agents[paneId]?.lead?.kind;
    if (mode === "chat" && lead) this.chatLatch.open(paneId, lead);
    this.updatePaneSpec(paneId, (p) => {
      p.view_mode = mode;
    });
    this.syncChatView(paneId);
  }

  get chatEnabled(): boolean {
    return this.config.chat_ui === true;
  }

  get chatDefaultAgents(): readonly string[] {
    return this.config.chat_default_agents ?? [];
  }

  get chatColors(): ChatColors {
    return this.config;
  }

  setChatSettings(patch: Partial<Pick<Config, "chat_ui" | "chat_default_agents" | ChatColorKey>>): void {
    Object.assign(this.config, patch);
    applyChatColors(this.config);
    this.persistDebounced();
    if (patch.chat_ui) this.refreshChatAgents();
    this.syncChatViews();
  }

  /// Put every terminal in the view its mode asks for now.
  private syncChatViews(): void {
    // Switch off and nothing left to undo: not a thing is looked at.
    if (!this.chatEnabled && this.chatStates.size === 0) return;
    for (const cache of this.paneCaches.values()) {
      for (const id of cache.keys()) this.syncChatView(id);
    }
  }

  private syncChatView(paneId: Uuid): void {
    const pane = this.findPaneById(paneId);
    if (!(pane instanceof TerminalPane)) return;
    const now = this._agents[paneId]?.lead?.kind ?? null;
    const lead = this.chatLeads.observe(paneId, now, pane.chatOn, Date.now());
    // Nothing else may happen in the pane when the grace runs out.
    if (lead && !now) setTimeout(() => this.syncChatView(paneId), LEAD_GRACE_MS + 50);
    const base = { switchOn: this.chatEnabled, lead, isManager: paneId === this.managerPane };
    const available = chatAvailable(base);
    const mode = available
      ? effectiveMode({
          ...base,
          viewMode: this.getPaneSpec(paneId)?.view_mode ?? "",
          defaultAgents: this.chatDefaultAgents,
          // No bracketed paste yet: the agent is still starting (a blank
          // screen before its trust or login prompt).
          ready: this.chatLatch.observe(paneId, lead, () => !pane.bracketedPaste || pane.typing || dialogOnly(pane.screenBlock()) !== null),
        })
      : "terminal";
    if (!available) this.chatLatch.forget(paneId);
    pane.setChatMode(mode === "chat");
    // In the terminal the user sees what was left unsent.
    if (!pane.chatOn) this.chatUnsent.delete(paneId);
    const state = !available ? undefined : pane.chatOn ? "on" : "off";
    if (this.chatStates.get(paneId) === state) return;
    if (state) this.chatStates.set(paneId, state);
    else this.chatStates.delete(paneId);
    const wsId = this.workspaceOfPane(paneId);
    if (wsId !== null) this.canvases.get(wsId)?.refreshTitles();
  }

  // ---- Manager agent (src/manager) -------------------------------------

  /// The manager's own pane, set by `startManager`; null when none runs.
  setManagerPane(id: Uuid | null): void {
    this.managerPane = id;
    this.syncChatViews();
  }

  /// Whether Claude Code hooks (agent tracking) are installed: the manager
  /// needs them to see its agents.
  agentTrackingOn(): boolean {
    return this.config.agent_tracking === true;
  }

  /// The running manager's pane, null when none runs.
  managerPaneId(): Uuid | null {
    return this.managerPane;
  }

  /// The manager agent's status (the lead's, `working`, `waiting`, ...), or null.
  managerPaneStatus(): string | null {
    const id = this.managerPane;
    return id ? (this._agents[id]?.lead?.status ?? null) : null;
  }

  /// The manager's screen shows a dialog only the owner can answer. Not one an
  /// agent that has exited left behind, nor a message that quotes one above
  /// the agent's input box.
  managerNeedsAnswer(): boolean {
    const id = this.managerPane;
    const pane = id ? this.findPaneById(id) : null;
    if (!id || !(pane instanceof TerminalPane) || !this._agents[id]?.lead) return false;
    return (
      dialogOnly(pane.screenBlock()) !== null &&
      movedOn(pane.screenTail(DIALOG_ROWS * 3), pane.lastSentText ?? undefined) === null
    );
  }

  /// `Config.manager.agent` ("claude" or "codex").
  managerAgentId(): string {
    return this.config.manager?.agent ?? "claude";
  }

  /// Choose the agent CLI the next Start runs (copied by the backend on save).
  setManagerAgent(agent: string): void {
    const m = this.config.manager ?? { agent: "claude", flags: "", workspace_id: 0, work_root: "" };
    this.config.manager = { ...m, agent };
    this.persistDebounced();
  }

  /// "Stop everything": Escape to the manager's own pane, and every link chain.
  /// True when a link chain was ended.
  interruptManager(): boolean {
    escapeManagerPane(this.managerHost());
    return this.linkCtl.stopAll();
  }

  /// `Config.manager.workspace_id` (0 = none yet).
  managerWorkspaceId(): number {
    return this.config.manager?.workspace_id ?? 0;
  }

  /// Remember the Manager workspace. The backend copies `workspace_id` on save;
  /// `work_root` is backend-owned and is never changed from here.
  setManagerWorkspaceId(id: number): void {
    const m = this.config.manager ?? { agent: "claude", flags: "", workspace_id: 0, work_root: "" };
    this.config.manager = { ...m, workspace_id: id };
    this.persistDebounced();
  }

  /// The shell family new panes get (for quoting a typed command line).
  defaultShellFamily(): ShellFamily {
    const name = this.defaultShell;
    return shellFamilyFromExecutable(this.shells.find((s) => s.name === name)?.executable);
  }

  /// Which workspace holds panel `id` (by the model, so a workspace not yet
  /// shown this run counts), or null.
  private panelWorkspace(id: Uuid): number | null {
    return workspaceIdOfPanel(this.config.workspaces, id);
  }

  /// A new workspace named `name` at the lowest free id, without switching to
  /// it or building its panes (they are built when it is first shown). It
  /// starts with one default shell panel, like any new workspace. Null at the
  /// workspace limit.
  async createWorkspaceNamed(name: string): Promise<number | null> {
    if (visibleCount(this.config.workspaces) >= MAX_WORKSPACES) return null;
    const id = this.lowestFreeId();
    const ws: Workspace = {
      id,
      name: name.trim() || `workspace-${id}`,
      root: paneNode(newPane(this.defaultShell)),
      panels: [],
    };
    this.config.workspaces.push(ws);
    this.normalizeInPlace();
    if (migrateWorkspace(ws, measureArea(this.host))) noteFilled(ws);
    this.mountWorkspace(ws);
    this.listChanged();
    return id;
  }

  /// Move workspace `wsId` to the end of its section, which for an
  /// uncategorised workspace is the end of the visible list (the
  /// `config.workspaces` order invariant of sections.ts holds).
  keepLast(wsId: number): void {
    const next = moveToSectionEnd(this.config.workspaces, wsId);
    if (next) {
      this.config.workspaces.splice(0, this.config.workspaces.length, ...next);
      this.listChanged();
    }
  }

  /// Add `spec` as a panel of workspace `wsId` without activating the
  /// workspace, switching what is on screen, moving focus or panning the
  /// view; `rect` places it exactly. A workspace never shown this run is
  /// hydrated first, still hidden (its saved panes spawn; the first show
  /// refits them: rule 14), so the new pane is live either way. Null for an
  /// unknown workspace.
  async spawnPanelIn(wsId: number, spec: PaneSpec, rect?: Rect, strictSpawn = false, agent?: string): Promise<Uuid | null> {
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    if (!ws || !this.canvases.has(wsId)) return null;
    // A workspace never shown this run is built hidden: its saved panes open
    // as plain shells (`launchPlan`), the owner starts them by opening it.
    // Concurrent calls wait for the same build.
    const building = this.hiddenHydrations.pending(wsId);
    if (building) {
      await building;
    } else if (!this.hydrated.has(wsId)) {
      this.hydrated.add(wsId);
      // Registered before the build starts: its first step already spawns a pane.
      await this.hiddenHydrations.begin(wsId, () => this.hydrateWorkspace(ws));
    }
    const others: Rect[] = panelList(ws).map((p) => ({ x: p.x, y: p.y, w: p.w, h: p.h }));
    const last = others[others.length - 1];
    // A memo's height says nothing about a chat's.
    const anchor = panelList(ws).at(-1);
    const chat = this.chatSizeFor(wsId, agent, anchor?.spec.pane_kind === "note" ? undefined : anchor);
    const size = chat ?? DEFAULT_PANEL;
    const want =
      rect ??
      (last
        ? // As wide as the chat, its right edge the anchor's: so it lands beside it.
          placeBeside(chat ? { x: last.x + last.w - chat.w, y: last.y, ...chat } : last, "right", others)
        : placeAtCenter({ x: size.w / 2, y: size.h / 2 }, size, others));
    const at = { size: { w: want.w, h: want.h }, center: { x: want.x + want.w / 2, y: want.y + want.h / 2 } };
    if (!(await this.insertPanel(ws, null, "center", spec, "manager panel spawn failed", at, true, strictSpawn))) return null;
    if (rect) this.movePanel(spec.id, rect);
    return spec.id;
  }

  /// Forget pane `id`'s saved startup command (the manager's: a restored
  /// Manager workspace must never re-run an old manager command line).
  forgetStartupCommand(id: Uuid): void {
    this.updatePaneSpec(id, (p) => {
      p.startup_cmd = null;
    });
    this.persistDebounced();
  }

  /// Whether `id` is an editor with unsaved edits.
  isDirtyEditor(id: Uuid): boolean {
    const pane = this.findPaneById(id);
    return pane instanceof EditorPane && pane.isDirty();
  }

  /// Whether closing editor `id` would lose work: unsaved edits in a live
  /// editor, or a crash-safety draft left on disk for one never opened this
  /// run. False for anything that is not an editor.
  async hasUnsavedEditor(id: Uuid): Promise<boolean> {
    if (this.isDirtyEditor(id)) return true;
    if (this.findPaneById(id)) return false;
    const wsId = this.panelWorkspace(id);
    const spec = this.config.workspaces.find((w) => w.id === wsId);
    if (!spec || findPanelSpec(spec, id)?.pane_kind !== "editor") return false;
    return coldDraftEntry(await api.loadEditorDraft(id).catch(() => "")) !== null;
  }

  /// Move and resize panel `paneId` of a canvas workspace. A split workspace
  /// arranges its tiles itself: `unsupported`.
  movePanel(paneId: Uuid, r: Rect): "ok" | "gone" | "unsupported" {
    const wsId = this.panelWorkspace(paneId);
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    if (!ws) return "gone";
    const canvas = this.canvases.get(ws.id);
    if (canvas?.isSplit()) return "unsupported";
    if (!setPanelRect(ws, paneId, r)) return "gone";
    canvas?.sync();
    this.persistDebounced();
    return "ok";
  }

  /// Whether panel `id` is in a workspace now.
  panelIsOpen(id: Uuid): boolean {
    return this.panelWorkspace(id) !== null;
  }

  /// End the manager's pane without depending on anything the user sees: a
  /// "close running agent?" dialog open on it is dismissed, the pane is
  /// removed and its PTY killed. True only when both are gone.
  async closeManagerPane(id: Uuid): Promise<boolean> {
    if (this.closing.has(id)) {
      dismissDialog();
      // The waiting close sees the cancel and leaves `closing` a few ticks on.
      for (let i = 0; i < 50 && this.closing.has(id); i++) await new Promise((r) => setTimeout(r, 0));
    }
    if (this.panelWorkspace(id) !== null) await this.closePane(id, true);
    if (this.panelWorkspace(id) !== null) return false;
    try {
      await api.killPaneChecked(id);
    } catch {
      return false;
    }
    return true;
  }

  /// Close panel `id` wherever its workspace is, without the agent confirm
  /// (the editor guard still asks, so the caller checks `isDirtyEditor`
  /// first). Also closes a panel of a workspace not shown this run. True
  /// when the panel is gone afterwards.
  async closePanelById(id: Uuid): Promise<boolean> {
    if (this.panelWorkspace(id) === null) return true;
    await this.closePane(id, true);
    return this.panelWorkspace(id) === null;
  }

  /// What the manager tools need from the app (`src/manager/managerOps.ts`).
  /// Nothing here switches workspace, focuses a pane or waits for a frame.
  managerHost(): ManagerHost {
    const term = (id: Uuid): TerminalPane | null => {
      const p = this.findPaneById(id);
      return p instanceof TerminalPane ? p : null;
    };
    const isTerminalSpec = (id: Uuid): boolean => {
      const ws = this.config.workspaces.find((w) => w.id === this.panelWorkspace(id));
      return (ws ? findPanelSpec(ws, id)?.pane_kind : undefined) === "terminal";
    };
    const hostLink = (wsId: number, l: AgentLink): HostLink => ({
      id: l.id,
      workspace: wsId,
      from: l.from,
      to: l.to,
      enabled: l.enabled,
      max_rounds: l.max_rounds,
      instruction: l.instruction ?? "",
      active: this.linkCtl.busy(l.from),
    });
    return {
      managerPaneId: () => this.managerPane,
      managerWorkspaceId: () => this.managerWorkspaceId(),
      workspaces: () =>
        this.config.workspaces.map((ws) => ({
          id: ws.id,
          name: ws.name,
          active: ws.id === this.activeId,
          archived: ws.archived === true,
          mode: this.canvases.get(ws.id)?.isSplit() ? "split" : "canvas",
          panels: panelSpecs(ws).length,
        })),
      panels: (wsId) =>
        this.config.workspaces
          .filter((ws) => wsId === undefined || ws.id === wsId)
          .flatMap((ws) =>
            panelSpecs(ws).map((spec) => {
              const lead = this._agents[spec.id]?.lead;
              return {
                id: spec.id,
                workspace: ws.id,
                kind: spec.pane_kind ?? "terminal",
                title: this.tabLabelFor(spec.id),
                cwd: spec.cwd ?? spec.file_path ?? "",
                agent: lead?.kind ?? null,
                status: lead?.status ?? (this.paneStatus.get(spec.id) ?? null),
              };
            }),
          ),
      workspaceOfPanel: (id) => this.panelWorkspace(id),
      isOpen: (id) => this.panelWorkspace(id) !== null,
      createWorkspace: async (name) => {
        const id = await this.createWorkspaceNamed(name);
        // The Manager workspace stays the last one.
        if (id !== null) this.keepLast(this.managerWorkspaceId());
        return id;
      },
      renameWorkspace: (id, name) => {
        if (!this.config.workspaces.some((w) => w.id === id)) return false;
        this.renameWorkspace(id, name);
        this.onWorkspacesChangeCb?.();
        return true;
      },
      switchWorkspace: (id) => this.activate(id),
      archiveWorkspace: (id) => this.archiveWorkspace(id),
      spawnPanel: async (req) => {
        if (!this.config.workspaces.some((w) => w.id === req.workspace)) return { err: "gone" };
        const spec = newPane(this.defaultShell, req.cwd);
        if (req.kind === "agent") {
          const detected = (await api.detectAgents().catch(() => [])).find((a) => a.id === req.agent);
          const cmd = detected ? agentCommand(detected, this.defaultShellFamily()) : null;
          if (cmd === null) return { err: "failed" };
          spec.startup_cmd = req.flags ? `${cmd} ${req.flags}` : cmd;
        } else if (req.command) {
          spec.startup_cmd = req.command;
        }
        if (req.title) spec.title = req.title;
        const id = await this.spawnPanelIn(req.workspace, spec, req.rect, false, req.kind === "agent" ? req.agent : undefined);
        return id === null ? { err: "failed" } : { id };
      },
      closePanel: (id) => this.closePanelById(id),
      isDirtyEditor: (id) => this.hasUnsavedEditor(id),
      movePanel: (id, r) => this.movePanel(id, r),
      layoutOrigin: (wsId) => {
        const ws = this.config.workspaces.find((w) => w.id === wsId);
        const list = ws ? panelList(ws) : [];
        if (list.length === 0) return { x: 0, y: 0 };
        return {
          x: Math.min(...list.map((p) => p.x)),
          y: Math.max(...list.map((p) => p.y + p.h)) + 24,
        };
      },
      terminal: term,
      hasAgent: (id) => !!this._agents[id]?.lead,
      sendToAgent: async (id, text, submit, notAfterMs) => {
        const idle = this.queuePhaseOf(id) !== "working";
        const at = Date.now();
        const r = await this.sendToPane(id, text, submit, undefined, { from: null, kind: "prompt" }, false, notAfterMs);
        // A new turn: its answer is no setup acknowledgement.
        if (r === "sent" && idle) this.linkCtl.prompted(id, at);
        return r;
      },
      links: (wsId) =>
        this.config.workspaces
          .filter((ws) => wsId === undefined || ws.id === wsId)
          .flatMap((ws) => (ws.links ?? []).map((l) => hostLink(ws.id, l))),
      createLink: (from, to, opts) => {
        const wsId = this.panelWorkspace(from);
        if (wsId === null || wsId !== this.panelWorkspace(to)) return { refusal: "not-terminal" };
        const links = this.linksOf(wsId);
        const refusal = linkRefusal(links, from, to, isTerminalSpec);
        if (refusal) return { refusal };
        const id = crypto.randomUUID();
        const patch: { max_rounds?: number; instruction?: string } = {};
        if (opts.max_rounds !== undefined) patch.max_rounds = opts.max_rounds;
        if (opts.instruction) patch.instruction = opts.instruction;
        const next = patchLink(withLink(links, from, to, id), id, patch);
        this.linkCtl.teacher.markQuiet(id);
        this.setLinks(wsId, next);
        return { link: hostLink(wsId, next.find((l) => l.id === id)!) };
      },
      deleteLink: (id) => this.deleteLink(id),
      queueRoleSetup: (id, text) => this.enqueueTagged(id, text, `${SETUP_TAG}role:${id}`),
      startChain: (id, text, peer) => this.startLinkChain(id, text, peer),
      linkLog: (id) => {
        const found = this.linkWorkspace(id);
        return found ? this.linkCtl.log.conversation(found.wsId, id) : null;
      },
      stopChains: (id) => this.stopLinkChainsOf(id),
      chainActive: (id) => this.linkCtl.busy(id),
    };
  }

  /// A menu answer was typed into `pane` from outside its terminal (the phone): see `answerNotesSubmit`.
  private noteAnswer(id: Uuid, pane: TerminalPane): void {
    if (answerNotesSubmit(this._agents[id]?.lead)) pane.noteSubmit();
  }

  /// Whether the pane's screen shows a real dialog right now (the raw read the
  /// remote debounce is fed with). The read is cached for half a second.
  private rawDialog(id: Uuid, now: number): boolean {
    const c = this.rawDialogs.get(id);
    if (c && now - c.at < 500) return c.seen;
    const pane = this.findPaneById(id);
    const seen =
      pane instanceof TerminalPane &&
      screenShowsDialog(pane.screenTail(DIALOG_ROWS * 3), pane.lastSentText ?? undefined);
    this.rawDialogs.set(id, { at: now, seen });
    return seen;
  }

  /// Open the queue dialog for the focused terminal pane.
  queuePromptFocused(): void {
    const id = this.activePaneId();
    if (id) this.openQueueDialogFor(id);
  }

  openQueueDialogFor(paneId: Uuid): void {
    if (!(this.findPaneById(paneId) instanceof TerminalPane)) return;
    void openQueueDialog({
      label: this.tabLabelFor(paneId),
      hasAgent: () => !!this._agents[paneId]?.lead,
      list: () => this.promptQueues.list(paneId),
      add: (text) => {
        if (this.promptQueues.add(paneId, text) < 0) return false;
        this.emitUserInput(paneId);
        this.queueChanged(paneId);
        // An idle agent takes it at once.
        this.pumpQueue(paneId);
        return true;
      },
      remove: (index) => this.removeQueued(paneId, index),
      clear: () => {
        const tags = this.promptQueues.clear(paneId);
        this.queueChanged(paneId);
        this.announceNotSent(paneId, tags);
      },
      subscribe: (cb) => {
        this.queueListeners.add(cb);
        return () => {
          this.queueListeners.delete(cb);
        };
      },
    });
  }

  private removeQueued(paneId: Uuid, index: number): void {
    const tags = this.promptQueues.remove(paneId, index);
    if (tags === null) return;
    this.queueChanged(paneId);
    this.announceNotSent(paneId, tags);
  }

  /// Tagged prompts the user took out of the queue were never delivered: tell
  /// the router, which ends their chain (the same path as a dead head).
  private announceNotSent(paneId: Uuid, tags: readonly string[]): void {
    for (const tag of tags) {
      paneEvents.emit({ kind: "tagged-prompt-delivered", paneId, tag, sent: false, at: Date.now() });
    }
  }

  /// Queue a tagged prompt (an agent link's delivery). False when `paneId` is
  /// not a terminal or its queue is full.
  enqueueTagged(paneId: Uuid, text: string, tag: string): boolean {
    if (!(this.findPaneById(paneId) instanceof TerminalPane)) return false;
    if (this.promptQueues.add(paneId, text, tag) < 0) return false;
    this.queueChanged(paneId);
    this.pumpQueue(paneId);
    return true;
  }

  // ── Agent links ───────────────────────────────────────────────────────────

  private fireLinksChange(): void {
    for (const cb of [...this.linkListeners]) cb();
  }

  /** The in-memory conversation log of agent links. */
  get linkLog(): LinkLog {
    return this.linkCtl.log;
  }

  onLinksChange(cb: () => void): () => void {
    this.linkListeners.add(cb);
    return () => {
      this.linkListeners.delete(cb);
    };
  }

  linksOf(wsId: number): readonly AgentLink[] {
    return this.config.workspaces.find((w) => w.id === wsId)?.links ?? [];
  }

  private linksOfPane(paneId: Uuid): readonly AgentLink[] {
    const wsId = this.workspaceOfPane(paneId);
    return wsId === null ? [] : this.linksOf(wsId);
  }

  private setLinks(wsId: number, next: AgentLink[]): void {
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    if (!ws) return;
    ws.links = next;
    this.persistDebounced();
    this.fireLinksChange();
  }

  /// Link `from` -> `to` (same workspace). Null on success, else why not.
  createLink(from: Uuid, to: Uuid): LinkRefusal | null {
    const wsId = this.workspaceOfPane(from);
    if (wsId === null || wsId !== this.workspaceOfPane(to)) return "not-terminal";
    const links = this.linksOf(wsId);
    const refusal = linkRefusal(links, from, to, (id) => this.findPaneById(id) instanceof TerminalPane);
    if (refusal) return refusal;
    const next = withLink(links, from, to, crypto.randomUUID());
    this.setLinks(wsId, next);
    this.linkCtl.teacher.linked(next[next.length - 1]);
    return null;
  }

  private linkWorkspace(id: string): { wsId: number; link: AgentLink } | null {
    for (const ws of this.config.workspaces) {
      const link = (ws.links ?? []).find((l) => l.id === id);
      if (link) return { wsId: ws.id, link };
    }
    return null;
  }

  updateLink(id: string, patch: { enabled?: boolean; max_rounds?: number; instruction?: string }): void {
    const found = this.linkWorkspace(id);
    if (!found) return;
    this.setLinks(found.wsId, patchLink(this.linksOf(found.wsId), id, patch));
    if (patch.enabled === false) {
      this.linkCtl.dropLink(id);
      this.linkCtl.endChainOf(found.link.from, "stopped");
      this.linkCtl.teacher.unlinked(found.link);
    }
    if (patch.enabled === true && !found.link.enabled) this.linkCtl.teacher.linked(found.link);
  }

  makeBidirectional(id: string): void {
    const found = this.linkWorkspace(id);
    if (!found) return;
    const next = withReturnLink(this.linksOf(found.wsId), found.link, crypto.randomUUID());
    this.setLinks(found.wsId, next);
    const { from, to } = found.link;
    for (const l of next) if ((l.from === from && l.to === to) || (l.from === to && l.to === from)) this.linkCtl.teacher.linked(l);
  }

  /// `replace`: a start takes over a running chain, like the panel menu's start.
  private pairReady(link: AgentLink, replace = false): boolean {
    for (const id of [link.from, link.to]) {
      if (!this.isLinkable(id) || !this._agents[id]?.lead) {
        showToast(t("links.startNoAgent"));
        return false;
      }
      if (!replace && this.linkCtl.busy(id)) {
        showToast(t("links.pairBusy"));
        return false;
      }
      if (this.promptQueues.count(id) >= MAX_QUEUED) {
        showToast(fill(t("links.queueFull"), { pane: this.tabLabelFor(id) }));
        return false;
      }
    }
    return true;
  }

  /// The manual way (after /clear, for old links): teaches both ends their peers now.
  shareLinkProtocol(id: string): void {
    const link = this.linkWorkspace(id)?.link;
    if (!link?.enabled || !this.pairReady(link)) return;
    this.linkCtl.teacher.teach(link.from);
    this.linkCtl.teacher.teach(link.to);
    showToast(t("links.shared"));
  }

  async startPair(id: string): Promise<void> {
    const link = this.linkWorkspace(id)?.link;
    if (!link?.enabled || !this.pairReady(link, true)) return;
    const text = await askText(t("links.startPrompt"));
    if (!text?.trim() || !this.linkWorkspace(id)?.link.enabled || !this.pairReady(link, true)) return;
    if (!this.linkCtl.start(link.from, text, link.to)) {
      showToast(fill(t("links.queueFull"), { pane: this.tabLabelFor(link.from) }));
    }
  }

  deleteLink(id: string): void {
    const found = this.linkWorkspace(id);
    if (!found) return;
    this.linkCtl.dropLink(id);
    this.linkCtl.endChainOf(found.link.from, "stopped");
    this.setLinks(found.wsId, withoutLink(this.linksOf(found.wsId), id));
    this.linkCtl.teacher.unlinked(found.link);
  }

  resetLinkRounds(id: string): void {
    this.linkCtl.router.resetRounds(id);
  }

  linkView(id: string): LinkView {
    return this.linkCtl.router.view(id);
  }

  /// The "Link to…" submenu of `paneId`: the other terminals of its workspace.
  /// Creating goes through `createLink`, so the refusals are the same as for a
  /// drag from a connector handle.
  private linkToEntries(paneId: Uuid): ContextMenuEntry[] {
    const wsId = this.workspaceOfPane(paneId);
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    const candidates = ws ? panelSpecs(ws).map((p) => ({ id: p.id, title: this.tabLabelFor(p.id) })) : [];
    const targets = linkTargets(this.linksOfPane(paneId), paneId, candidates, (id) => this.isLinkable(id));
    if (targets.length === 0) return [{ label: t("links.linkToNone"), disabled: true }];
    return targets.map((tg): ContextMenuEntry => ({
      label: tg.title,
      disabled: tg.refusal !== null,
      ...(tg.refusal ? { title: t(LINK_REFUSAL_KEY[tg.refusal]) } : {}),
      onSelect: () => {
        const refusal = this.createLink(paneId, tg.id);
        if (refusal) showToast(t(LINK_REFUSAL_KEY[refusal]));
      },
    }));
  }

  /// True for a terminal panel: the only kind a link can join.
  isLinkable(paneId: Uuid): boolean {
    return this.findPaneById(paneId) instanceof TerminalPane;
  }

  canStartLinkConversation(paneId: Uuid): boolean {
    return this.linkStartBlocker(paneId) === null;
  }

  /// Why the menu's start item is greyed out (null: it is not).
  linkStartBlocker(paneId: Uuid): "no-link" | "no-agent" | null {
    return startBlocker(!!this._agents[paneId]?.lead, this.linksOfPane(paneId), paneId);
  }

  async startLinkConversation(paneId: Uuid): Promise<void> {
    if (!this.canStartLinkConversation(paneId)) return;
    const text = await askText(t("links.startPrompt"));
    if (text === null || text.trim() === "") return;
    if (!this.linkCtl.start(paneId, text)) {
      showToast(fill(t("links.queueFull"), { pane: this.tabLabelFor(paneId) }));
    }
  }

  /// Phone and manager start: queued even behind a busy agent, so no fit or dialog check.
  startLinkChain(paneId: Uuid, text: string, peer?: Uuid): LinkStartResult {
    for (const id of peer === undefined ? [paneId] : [paneId, peer]) {
      if (!this.isLinkable(id) || !this._agents[id]?.lead) return "gone";
    }
    if (text.trim() === "") return "empty";
    return this.linkCtl.tryStart(paneId, text, peer);
  }

  stopLinkChainsOf(paneId: Uuid): "stopped" | "none" | "gone" {
    if (!this.isLinkable(paneId)) return "gone";
    return this.linkCtl.stopChainsOf(paneId) ? "stopped" : "none";
  }

  linkSummary(paneId: Uuid): { out: number; active: boolean } {
    return { out: outgoing(this.linksOfPane(paneId), paneId).length, active: this.linkCtl.busy(paneId) };
  }

  startLinkConversationFocused(): void {
    const id = this.activePaneId();
    if (id) void this.startLinkConversation(id);
  }

  stopAllLinks(): void {
    this.linkCtl.stopAll();
  }

  /// Cancel queued prompts whose tag `pred` accepts (never one mid-delivery).
  dropTaggedPrompts(pred: (tag: string) => boolean): void {
    for (const id of this.promptQueues.dropTagged(pred)) this.queueChanged(id);
  }

  /// The queue of `paneId` changed: repaint its badge, tab label and tree row.
  private queueChanged(paneId: Uuid): void {
    this.paintFlags(paneId);
    const wsId = this.workspaceOfPane(paneId);
    if (wsId !== null) this.canvases.get(wsId)?.refreshTitles();
    this.notifyTree();
    for (const cb of this.queueListeners) cb();
    this.syncQueueTimer();
  }

  /// Run the timer only while a queue or a hand-off waits. It pumps both: a
  /// refused delivery (RETRY_MS) and the 20 s re-arm have no other trigger.
  private syncQueueTimer(): void {
    const needed = this.promptQueues.queuedPanes().length > 0 || this.handoffs.size > 0;
    if (!needed) {
      if (this.queueTimer !== null) clearInterval(this.queueTimer);
      this.queueTimer = null;
      return;
    }
    if (this.queueTimer !== null) return;
    this.queueTimer = setInterval(() => {
      this.pumpHandoffs();
      for (const id of this.promptQueues.queuedPanes()) this.pumpQueue(id);
      this.syncQueueTimer();
    }, QUEUE_TICK_MS);
  }

  /// The phase a queued prompt is delivered by: the phone's rule for a process
  /// lead (its pane's `attention` without a dialog is ready), `phaseOf` for a
  /// hook lead.
  /// The pane's lead as the chat and the phone see it: a `waiting` the screen
  /// has moved on from reads as what the screen shows. The tree keeps the
  /// backend's own.
  private pageLead(paneId: Uuid): AgentSnapshot[string]["lead"] {
    const lead = this._agents[paneId]?.lead;
    if (lead?.status !== "waiting") return lead;
    const pane = this.findPaneById(paneId);
    if (!(pane instanceof TerminalPane)) return lead;
    const screen =
      dialogOnly(pane.screenBlock()) === null
        ? movedOn(pane.screenTail(DIALOG_ROWS * 3), pane.lastSentText ?? undefined)
        : null;
    const now = this.staleWaiting.observe(paneId, screen, Date.now());
    return now === null ? lead : { ...lead, status: now === "ready" ? "done" : now };
  }

  private pageAgents(): AgentSnapshot {
    const out: AgentSnapshot = {};
    for (const [id, agents] of Object.entries(this._agents)) {
      const lead = this.pageLead(id);
      out[id] = lead === agents.lead ? agents : { ...agents, lead };
    }
    return out;
  }

  private queuePhaseOf(paneId: Uuid): AgentPhase {
    if (this.newTurnAfterStop(paneId)) return "working";
    return queuePhase(this.pageLead(paneId), this.paneStatus.get(paneId) ?? "idle", () =>
      this.remoteDialogs.stable(paneId),
    );
  }

  /// A prompt is being written into the pane and its Enter is still to come.
  private sending(paneId: Uuid): boolean {
    const delivery = this.deliveries.get(paneId);
    return delivery !== undefined && !delivery.ended;
  }

  /// Deliver the next queued prompt to `paneId` if its agent is ready for it.
  private pumpQueue(paneId: Uuid): void {
    const pane = this.findPaneById(paneId);
    if (!(pane instanceof TerminalPane) || this.chatUnsent.has(paneId) || this.modelBusy.has(paneId)) return;
    // Pasted into a direct send, the two would become one message.
    if (this.sending(paneId)) return;
    if (this.modelStuck(paneId)) return;
    // A link hop whose chain ended (or whose pane the human took over) is never pasted.
    for (;;) {
      const head = this.promptQueues.headTag(paneId);
      if (head === undefined || !LinkRouter.isLinkTag(head) || (this.linkCtl.router.liveTag(head) && !this.linkOff(head))) break;
      this.dropTaggedPrompts((t) => t === head);
      paneEvents.emit({ kind: "tagged-prompt-delivered", paneId, tag: head, sent: false, at: Date.now() });
    }
    const next = this.promptQueues.headTag(paneId);
    if (next !== undefined && (LinkRouter.isLinkTag(next) || isSetupTag(next))) {
      // While the pane's answer is being read, a link hop or setup pasted in would
      // make that read stale; the queue is pumped again when the read ends.
      if (this.linkCtl.isReading(paneId)) return;
      // Nor behind text the owner has not sent. A box that reads empty, or cannot
      // be read, holds nothing back; every scan pumps the queue again.
      if (hasDraft(paneId) && pane.inputBoxText()) return;
      // Nor into a shell: an agent in its background would let the message's
      // lines run as commands.
      if (pane.atShellPrompt()) return;
    }
    const text = this.promptQueues.claim(
      paneId,
      this.queuePhaseOf(paneId),
      () => pane.screenBlock() !== null,
      Date.now(),
      { focused: this.focusedPaneId === paneId, inputAt: pane.userInputAt },
    );
    const link = next !== undefined && (LinkRouter.isLinkTag(next) || isSetupTag(next));
    if (text !== null) void this.deliverQueued(paneId, pane, text, link ? next : undefined);
  }

  /// The hop's link was disabled or deleted (perhaps mid-delivery).
  private linkOff(tag: string): boolean {
    const id = LinkRouter.linkIdOf(tag);
    return id !== null && !this.linkWorkspace(id)?.link.enabled;
  }

  /// After a Stop an agent may put the stopped prompt back in its box, and a
  /// paste would be glued to it. False = do not paste: the box holds text that
  /// is not ours, or ours would not go away. A box that cannot be read counts
  /// as empty, so "Stop, then type again" keeps working, unless Claude's screen
  /// still shows our prompt where its box is.
  private async clearRestored(paneId: Uuid, pane: TerminalPane, deadlineMs?: number): Promise<boolean> {
    if (!afterStop(paneId)) return true;
    const box = pane.inputBoxText();
    if (box === null) {
      return this._agents[paneId]?.lead?.kind !== "claude" || !showsInBox(pane.screenTail(DIALOG_ROWS * 3), pane.lastSentText);
    }
    if (box === "") return true;
    // One Ctrl+C empties a non-empty box of these two (on an empty one it
    // arms the exit).
    if (!clearsOnCtrlC(this._agents[paneId]?.lead?.kind) || !isRestoredPrompt(box, pane.lastSentText)) return false;
    if (clearWasSent(paneId)) return false;
    let cleared = false;
    try {
      const written = pane.writeRaw("\x03");
      noteClearSent(paneId);
      await written;
      const started = Date.now();
      for (let i = 0; !cleared && i < 10 && mayPoll(started, deadlineMs); i++) {
        await new Promise<void>((done) => setTimeout(done, 100));
        cleared = pane.inputBoxText() === "";
      }
    } catch (e) {
      console.warn("clearing the restored prompt failed:", e);
    }
    return cleared;
  }

  /// A Stop overtook the paste of `text`: no Enter was written, so take the
  /// text out of the box again. False = it is still there.
  private async clearCancelled(paneId: Uuid, pane: TerminalPane, deadlineMs?: number): Promise<boolean> {
    noteStopped(paneId);
    // The agent may still be drawing the paste.
    const started = Date.now();
    for (let i = 0; i < 10 && !pane.inputBoxText() && mayPoll(started, deadlineMs); i++) {
      await new Promise<void>((done) => setTimeout(done, 100));
    }
    return !!pane.inputBoxText() && this.clearRestored(paneId, pane, deadlineMs);
  }

  /// An Escape right after an Enter would be read before the prompt is: wait
  /// (up to 1 s after it) until the agent has taken it.
  private async promptTaken(paneId: Uuid, enteredAt: number, wasWorking: boolean): Promise<void> {
    while (Date.now() - enteredAt < 1000) {
      const pane = this.findPaneById(paneId);
      if (pane instanceof TerminalPane && pane.inputBoxText() === "") return;
      // Already working when sent: that says nothing about this prompt.
      if (!wasWorking && this.pageLead(paneId)?.status === "working") return;
      await new Promise<void>((done) => setTimeout(done, 100));
    }
  }

  /// Paste `text` the way a user paste would, then press Enter once the paste
  /// is written (the Enter is re-checked against the agent and the screen).
  private async deliverQueued(paneId: Uuid, pane: TerminalPane, text: string, linkTag?: string): Promise<void> {
    const fit = (): boolean => {
      if (linkTag !== undefined && this.linkOff(linkTag)) return false;
      return !!this._agents[paneId]?.lead && this.queuePhaseOf(paneId) !== "waiting";
    };
    // A shell prompt reported after the paste means the agent is gone from the
    // foreground: no Enter. (The paste's echo moves the screen, so
    // `atShellPrompt` cannot be asked again.)
    let reports = 0;
    const delivery = newDelivery();
    this.deliveries.set(paneId, delivery);
    const { outcome, entered } = await runDelivery({
      queues: this.promptQueues,
      paneId,
      now: Date.now,
      announce: (tag, sent) =>
        paneEvents.emit({ kind: "tagged-prompt-delivered", paneId, tag, sent, at: Date.now() }),
      changed: () => this.queueChanged(paneId),
      attempt: async (mark) => {
        if (!(await this.clearRestored(paneId, pane)) || !fit()) return;
        const clearable = clearsOnCtrlC(this._agents[paneId]?.lead?.kind);
        if (delivery.stopped) {
          // Stopped before anything was written: it goes back to the user.
          delivery.restored = text;
          mark.delivered();
          return;
        }
        if (linkTag !== undefined && pane.atShellPrompt()) return;
        reports = promptReports(paneId);
        if (!pane.pasteText(text)) return;
        // Written (even if only partly): this prompt is spent whatever
        // follows, or it would be pasted a second time on top of itself.
        mark.delivered();
        // A torn paste gets no Enter; both cases end as "not sent".
        if (await pane.pasteFlushed()) {
          if (
            await pane.submitAfterPaste(
              300,
              () =>
                !(delivery.stopped && clearable) &&
                fit() &&
                (linkTag === undefined || promptReports(paneId) === reports) &&
                pane.screenBlock(text, true) === null,
              () => this.agentSnapshotAt,
              false,
              () => (delivery.enteredAt = Date.now()),
            )
          ) {
            this.queueSent.set(paneId, { n: (this.queueSent.get(paneId)?.n ?? 0) + 1, text });
            mark.entered();
            this.linkCtl.prompted(paneId, delivery.enteredAt ?? Date.now());
          } else if (delivery.stopped && (await this.clearCancelled(paneId, pane))) {
            delivery.restored = text;
          }
        }
      },
    }).finally(delivery.end);
    if (delivery.restored !== null) this.promptQueues.cleared(paneId);
    // A stopped prompt is back with the user: nothing to report.
    if (outcome !== "delivered" || delivery.restored !== null) return;
    const label = this.tabLabelFor(paneId);
    if (!entered) {
      showToast(fill(t("queue.notSent"), { pane: label }), () => void this.focusPane(paneId), STICKY_TOAST);
    } else if (this.workspaceOfPane(paneId) !== this.activeId) {
      showToast(fill(t("queue.delivered"), { pane: label }), () => void this.focusPane(paneId));
    }
  }

  // ── Broadcast input ───────────────────────────────────────────────────────
  // While on for a workspace, what the user types or pastes into its focused
  // terminal is mirrored to the other terminals whose tab is shown there.

  isBroadcasting(wsId: number = this.activeId): boolean {
    return this.broadcast.isOn(wsId);
  }

  onBroadcastChange(cb: () => void): () => void {
    this.broadcastListeners.add(cb);
    return () => {
      this.broadcastListeners.delete(cb);
    };
  }

  private emitBroadcast(): void {
    for (const cb of this.broadcastListeners) cb();
  }

  toggleBroadcast(wsId: number = this.activeId): void {
    const on = this.broadcast.toggle(wsId);
    this.paintAllFlags(wsId);
    this.emitBroadcast();
    showToast(t(on ? "broadcast.on" : "broadcast.off"));
  }

  private broadcastPanes(wsId: number): BroadcastPane[] {
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    const cache = this.paneCaches.get(wsId);
    if (!ws || !cache) return [];
    const canvas = this.canvases.get(wsId);
    const fs = canvas?.fullscreenId() ?? null;
    // On screen, like `isPaneVisible`: not off the canvas view, not a card,
    // not behind a fullscreen panel.
    const shown = (id: Uuid): boolean => {
      const panel = panelList(ws).find((p) => p.spec.id === id);
      if (!canvas || !panel) return false;
      return isPanelShown({
        v: canvas.view(),
        r: { x: panel.x, y: panel.y, w: panel.w, h: panel.h },
        area: canvas.areaSize(),
        baseFontPx: this.fontSize,
        fullscreenId: fs,
        id,
      });
    };
    return applyZoom(
      [...cache].map(([id, pane]) => ({
        id,
        terminal: pane instanceof TerminalPane,
        shown: shown(id),
      })),
      fs ? new Set([fs]) : null,
    );
  }

  /// Run `fn` on each terminal that mirrors `sourceId`'s user input: only
  /// while broadcast is on, and only for the focused pane of its workspace.
  private forBroadcastTargets(sourceId: Uuid, fn: (pane: TerminalPane) => void): void {
    if (this.focusedPaneId !== sourceId) return;
    const wsId = this.workspaceOfPane(sourceId);
    if (wsId === null || !this.broadcast.isOn(wsId)) return;
    for (const id of broadcastTargets(sourceId, this.broadcastPanes(wsId))) {
      const pane = this.findPaneById(id);
      if (pane instanceof TerminalPane) {
        fn(pane);
        this.emitUserInput(id);
      }
    }
  }

  /// The pane's agent waits on a prompt, or its screen shows a menu/dialog:
  /// keys typed now answer it and do not take the pane over from a link chain.
  private answeringPrompt(paneId: Uuid): boolean {
    const pane = this.findPaneById(paneId);
    if (!(pane instanceof TerminalPane)) return false;
    return this.queuePhaseOf(paneId) === "waiting" || dialogOnly(pane.screenBlock()) !== null;
  }

  /// A human drove `paneId` (typing, phone prompt/answer, broadcast, hot key,
  /// drop, the queue dialog): it leaves any agent-link chain.
  private emitUserInput(paneId: Uuid, submit = true): void {
    paneEvents.emit({ kind: "user-input", paneId, at: Date.now(), ...(submit ? {} : { submit }) });
  }

  // ── Pane badges (queued count, broadcast) ─────────────────────────────────

  private paintFlags(paneId: Uuid): void {
    const el = this.host.querySelector<HTMLElement>(`.pane[data-pane-id="${paneId}"]`);
    if (!el) return;
    const n = this.promptQueues.count(paneId);
    const wsId = this.workspaceOfPane(paneId);
    const bc =
      wsId !== null &&
      this.broadcast.isOn(wsId) &&
      broadcastParticipants(this.broadcastPanes(wsId)).includes(paneId);
    paintPaneFlags(el, {
      queuedText: n > 0 ? fill(t("queue.badge"), { n }) : null,
      broadcastText: bc ? t("broadcast.badge") : null,
    });
  }

  private paintAllFlags(wsId: number): void {
    for (const id of this.paneCaches.get(wsId)?.keys() ?? []) this.paintFlags(id);
  }

  /// The clocks behind a lead agent's elapsed time and stuck badge in the
  /// workspace panel (epoch ms; null where unknown).
  agentClock(paneId: Uuid): AgentClock {
    const pane = this.findPaneById(paneId);
    return {
      since: this.agentClocks.statusSince(paneId) ?? this.statusSince.get(paneId) ?? null,
      outputAt: pane instanceof TerminalPane ? pane.outputAt : null,
      toolSince: this.agentClocks.toolSince(paneId),
    };
  }

  /// Subscribe to tree-relevant changes. Returns an unsubscribe function.
  onTreeChange(cb: () => void): () => void {
    this.treeListeners.add(cb);
    return () => {
      this.treeListeners.delete(cb);
    };
  }

  private notifyTree(): void {
    for (const cb of this.treeListeners) cb();
    this.scheduleInboxChange();
  }

  // ── Attention inbox ───────────────────────────────────────────────────────

  /// An exact Codex turn end from the rollout tail.
  noteCodexTurnEnded(e: CodexTurnEndedEvent): void {
    const now = Date.now();
    if (this.codexTurns.exact(e.pane_id, e.session_id, e.turn_id)) {
      paneEvents.emit({ kind: "agent-turn-ended", paneId: e.pane_id, agent: "codex", at: now });
    }
  }

  /// The pane left the rollout tail (gone or rebound): forget its turn state.
  noteCodexTailEnded(paneId: Uuid): void {
    this.codexTurns.reset(paneId);
  }

  private forgetInbox(paneId: Uuid): void {
    this.codexTurns.reset(paneId);
    this.linkCtl.forgetPane(paneId);
    this.fireLinksChange();
    this.promptQueues.forget(paneId);
    this.modelUnsent.delete(paneId);
    this.handoffs.delete(paneId);
    this.syncQueueTimer();
    this.statusSince.delete(paneId);
    this.remoteClock.forget(paneId);
    this.queueSent.delete(paneId);
    this.remoteDialogs.forget(paneId);
    this.rawDialogs.delete(paneId);
    this.staleWaiting.forget(paneId);
    this.chatLatch.forget(paneId);
    this.chatLeads.forget(paneId);
    this.chatStates.delete(paneId);
    this.readHistoryLog.remove(paneId);
    this.scheduleInboxChange();
  }

  /// Subscribe to the remote publisher's direct triggers (a pane's status
  /// changed, the agent scan heartbeat). Not coalesced, not frame-bound.
  onRemoteWake(cb: () => void): () => void {
    this.remoteWake.add(cb);
    return () => {
      this.remoteWake.delete(cb);
    };
  }

  private wakeRemote(): void {
    for (const cb of this.remoteWake) {
      try {
        cb();
      } catch (e) {
        console.warn("remote wake failed:", e);
      }
    }
  }

  /// Subscribe to inbox changes (status, tree, closes), coalesced to at most
  /// one call per animation frame. Returns an unsubscribe function.
  onInboxChange(cb: () => void): () => void {
    this.inboxListeners.add(cb);
    return () => {
      this.inboxListeners.delete(cb);
    };
  }

  private scheduleInboxChange(): void {
    if (this.inboxFrame !== null || this.inboxListeners.size === 0) return;
    this.inboxFrame = requestAnimationFrame(() => {
      this.inboxFrame = null;
      for (const cb of this.inboxListeners) cb();
    });
  }

  private inboxLabels() {
    return {
      terminal: t("terminal.defaultTitle"),
      browser: t("tree.browser"),
      subagent: t("tree.subagent"),
      git: t("git.title"),
      token_usage: t("usage.title"),
      memo: t("memo.title"),
      files: t("files.title"),
      editor: t("launcher.editor"),
    };
  }

  /// The inbox row for one pane, or null when it is not in attention/done (or
  /// is not in a hydrated workspace).
  private buildInboxItem(paneId: Uuid, labels = this.inboxLabels()): InboxItem | null {
    const status = this.paneStatus.get(paneId) ?? "idle";
    if (status !== "attention" && status !== "done") return null;
    const wsId = this.workspaceOfPane(paneId);
    if (wsId === null) return null;
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    const spec = ws ? findPanelSpec(ws, paneId) : null;
    if (!ws || !spec) return null;
    return {
      paneId,
      wsId,
      wsLabel: formatWorkspaceLabel(wsId, ws.name ?? null, this.workspacePosition(wsId)),
      paneLabel: paneLabel(spec, labels),
      agentKind: this._agents[paneId]?.lead?.kind ?? null,
      status,
      since: this.statusSince.get(paneId) ?? Date.now(),
    };
  }

  // ── Quota-aware account switching ─────────────────────────────────────────
  // Detection and ranking are accounts/quotaModel.ts; this feeds it the quota
  // cards the Usage view reads, marks the panes, and runs the switch.

  /// Re-read the per-account quotas every minute (every 5 while the window is
  /// hidden), only while some live pane runs an agent that uses accounts (see
  /// `quotaPollWanted`); the timer is stopped otherwise.
  private syncQuotaWatch(): void {
    const wanted = quotaPollWanted(this.liveAgentKinds());
    if (!wanted) {
      if (this.quotaTimer !== null) clearInterval(this.quotaTimer);
      this.quotaTimer = null;
      return;
    }
    if (this.quotaTimer !== null) return;
    const poll = (): void => void this.pollQuota();
    this.quotaTimer = setInterval(poll, 60_000);
    window.setTimeout(poll, 5_000);
  }

  private liveAgentKinds(): string[] {
    const kinds: string[] = [];
    for (const [id, agents] of Object.entries(this._agents)) {
      if (agents.lead && this.findPaneById(id) instanceof TerminalPane) kinds.push(agents.lead.kind);
    }
    return kinds;
  }

  private async pollQuota(): Promise<void> {
    if (!quotaPollDue(document.hidden, Date.now() - this.quotaReadAt) || !quotaPollWanted(this.liveAgentKinds())) return;
    this.quotaReadAt = Date.now();
    if (await this.readQuota()) this.warnQuota();
  }

  /// One read of the quota cards at a time, shared by the poll and a phone.
  /// False when it failed. One that has not returned after 60 s is no longer
  /// shared, so it cannot stop the reads (and the warning) after it.
  private readQuota(): Promise<boolean> {
    const startedMs = Date.now();
    if (this.quotaReading && startedMs - this.quotaReading.startedMs < 60_000) return this.quotaReading.done;
    const done: Promise<boolean> = api
      .getTokenUsage()
      .then(({ providers }) => {
        // An abandoned read that comes back after a later one is old news.
        if (this.quotaData && this.quotaData.startedMs > startedMs) return true;
        this.quotaData = { providers, startedMs, atMs: Date.now() };
        this.quotaProviders = providers;
        this.recomputeQuota();
        return true;
      })
      .catch(() => false)
      .finally(() => {
        if (this.quotaReading?.done === done) this.quotaReading = null;
      });
    this.quotaReading = { startedMs, done };
    return done;
  }

  /// The `usage` op. Works with no agent running (the poll is off then) and
  /// leaves the poll's schedule, hence its warning, alone.
  private async usageForPhone(): Promise<RemoteUsage> {
    // True: read. False: the read failed. Null: still waiting.
    let read: boolean | null = true;
    if (!this.quotaData || Date.now() - this.quotaData.atMs >= 60_000) {
      let timer: number | undefined;
      // 3 s: the phone gives up at 5 s, and a hidden window's timers run late.
      const gaveUp = new Promise<null>((done) => (timer = window.setTimeout(done, 3_000, null)));
      read = await Promise.race([this.readQuota(), gaveUp]);
      window.clearTimeout(timer);
    }
    const data = this.quotaData;
    if (!data) return USAGE_NOT_READY;
    // A late read says nothing against the last data but its age.
    const now = read === null ? Date.now() : data.atMs;
    return buildUsage(data.providers, this.accounts, data.atMs, read === false, now);
  }

  /// Say once when a running agent's account reaches 80% of a usage window.
  private warnQuota(): void {
    const running: { account: string; agent: string }[] = [];
    for (const [id, agents] of Object.entries(this._agents)) {
      const agent = agents.lead?.kind;
      if (!agent || !(this.findPaneById(id) instanceof TerminalPane)) continue;
      running.push({ account: this.runningAccountOf(id), agent });
    }
    for (const w of this.quotaWarner.check(this.quotaProviders, running, Date.now() / 1000)) {
      const text = this.quotaWarningText(w);
      showToast(text, () => openTokenDock(), 15000);
      if (this.config.notify_on_bell) void api.notify(t("quota.warnTitle"), text).catch(() => {});
    }
  }

  private quotaWarningText(w: QuotaWarning): string {
    let agent = agentDisplayName(w.agent);
    if (this.accounts.length > 0) {
      const name =
        w.account === ""
          ? t("usage.default_account")
          : w.account === ACCOUNT_NONE
            ? t("usage.home_account")
            : this.accountNameOf(w.account);
      agent += ` (${name})`;
    }
    const key = w.window === 300 ? "quota.warnFive" : "quota.warnWeek";
    const text = fill(t(key), { agent, n: String(Math.floor(w.used)) });
    if (w.resetsAt === null) return text;
    const at = new Date(w.resetsAt * 1000);
    const today = at.toDateString() === new Date().toDateString();
    const time = at.toLocaleString(getLang(), {
      ...(today ? {} : { month: "short", day: "numeric" }),
      hour: "numeric",
      minute: "2-digit",
    });
    return `${text} · ${fill(t("quota.warnReset"), { time })}`;
  }

  /// The account `paneId`'s agent really runs under: the PTY's own when it is
  /// live (a changed setting only applies at the next start), else the
  /// configured one. "" = default login.
  private runningAccountOf(paneId: Uuid): string {
    const pane = this.findPaneById(paneId);
    const live = pane instanceof TerminalPane ? pane.liveAccountId() : null;
    return live ?? (this.getPaneSpec(paneId)?.account || this.workspaceAccountOfPane(paneId) || "");
  }

  private recomputeQuota(): void {
    const marks = new Map<Uuid, QuotaMark>();
    this.quotaAlerts.clear();
    const candidates = switchCandidates(this.accounts.map((a) => a.id));
    const now = Date.now() / 1000;
    for (const [id, agents] of Object.entries(this._agents)) {
      const kind = agents.lead?.kind;
      if (!kind || !agentUsesAccounts(kind) || !(this.findPaneById(id) instanceof TerminalPane)) continue;
      const alert = quotaAlert(this.quotaProviders, candidates, this.runningAccountOf(id), kind, now);
      if (!alert) continue;
      marks.set(id, { level: alert.level, used: alert.used });
      this.quotaAlerts.set(id, { ...alert, kind });
    }
    if (setQuotaMarks(marks)) {
      this.refreshAccountTitles();
      this.scheduleInboxChange();
    }
  }

  /// Panes whose agent's account is near / at its limit with another account
  /// available, listed beside the attention inbox.
  quotaInboxItems(): QuotaInboxItem[] {
    const labels = this.inboxLabels();
    const rows: QuotaInboxItem[] = [];
    for (const [paneId, a] of this.quotaAlerts) {
      const wsId = this.workspaceOfPane(paneId);
      const ws = wsId === null ? null : this.config.workspaces.find((w) => w.id === wsId);
      const spec = ws ? findPanelSpec(ws, paneId) : null;
      if (wsId === null || !ws || !spec) continue;
      rows.push({
        paneId,
        wsId,
        wsLabel: formatWorkspaceLabel(wsId, ws.name ?? null, this.workspacePosition(wsId)),
        paneLabel: paneLabel(spec, labels),
        agentKind: a.kind,
        level: a.level,
        used: a.used,
      });
    }
    return buildQuotaInbox(rows);
  }

  private accountNameOf(id: string): string {
    if (id === ACCOUNT_NONE) return t("account.none");
    return this.accounts.find((a) => a.id === id)?.name || id;
  }

  /// The command that starts agent `kind` again in a restarted shell of
  /// `paneId`, or null when it has no launcher there. The bare agent, unless
  /// the pane's own startup command shows it ran with the permission-bypass
  /// arguments: restarting under another account never grants them.
  private agentRestartLauncher(paneId: Uuid, kind: string, detected: readonly DetectedAgent[]): string | null {
    const family = this.paneShellFamily(paneId);
    const agent = launchableAgents(detected, family).find((l) => l.agent.id === kind)?.agent;
    return agent ? switchAccountCommand(agent, family, this.getPaneSpec(paneId)?.startup_cmd) : null;
  }

  /// A user's account choice for one pane (settings dialog): applies it, then
  /// offers to restart the terminal if that left it running under another
  /// account. Internal callers (`switchAccountFor`, `removeAccount`) use
  /// `setPaneAccount` and never ask.
  choosePaneAccount(paneId: Uuid, account: string): void {
    const before = this.getPaneSpec(paneId)?.account ?? "";
    this.setPaneAccount(paneId, account);
    if (before !== account) void this.offerAccountRestart([paneId]);
  }

  /// Same for a workspace's default account (right-click menu).
  chooseWorkspaceAccount(wsId: number, account: string): void {
    if (this.getWorkspaceAccount(wsId) === account) return;
    this.setWorkspaceAccount(wsId, account);
    const ws = this.config.workspaces.find((w) => w.id === wsId);
    if (ws) void this.offerAccountRestart(panelSpecs(ws).map((p) => p.id));
  }

  /// The running terminals among `paneIds` whose PTY was started under another
  /// account than the one configured now. A pane that is not spawned or whose
  /// shell exited is not among them: its next start reads the config.
  private accountRestartTargets(paneIds: readonly Uuid[]): TerminalPane[] {
    const found: TerminalPane[] = [];
    for (const id of paneIds) {
      const pane = this.findPaneById(id);
      if (pane instanceof TerminalPane) found.push(pane);
    }
    const ids = new Set<string>(
      panesNeedingAccountRestart(
        found.map((p) => ({ id: p.id, badgeId: this.accountBadgeOnly(p.id)?.id ?? null, liveId: p.liveAccountId() })),
      ),
    );
    return found.filter((p) => ids.has(p.id));
  }

  /// What a restart does to the agents in `paneIds`, as paragraphs for the
  /// confirm dialog: which start again, which are busy, which cannot.
  private restartAgentNotes(paneIds: readonly Uuid[], detected: readonly DetectedAgent[]): string[] {
    const leads = paneIds.flatMap((id) => {
      const lead = this._agents[id]?.lead;
      return lead ? [{ id, lead }] : [];
    });
    if (leads.length === 0) return [];
    const names = (rows: typeof leads): string =>
      joinAgentNames(rows.map((r) => agentDisplayName(r.lead.kind)));
    const notes = [fill(t("account.restartAgents"), { list: names(leads) })];
    const busy = leads.filter((r) => r.lead.status === "working" || r.lead.status === "waiting");
    if (busy.length) notes.push(fill(t("account.restartBusy"), { list: names(busy) }));
    const lost = leads.filter(
      (r) => accountRestartCommand(true, this.agentRestartLauncher(r.id, r.lead.kind, detected)).agentLost,
    );
    if (lost.length) notes.push(fill(t("account.restartNoLauncher"), { list: names(lost) }));
    return notes;
  }

  private accountRestartAsking = false;

  /// After an account choice: one dialog for every affected terminal, "restart
  /// now" or "later" (Esc counts as later; the pending badge stays and
  /// "Restart terminal" applies it afterwards).
  private async offerAccountRestart(paneIds: readonly Uuid[]): Promise<void> {
    if (this.accountRestartAsking || this.accountRestartTargets(paneIds).length === 0) return;
    this.accountRestartAsking = true;
    try {
      const detected = await api.detectAgents().catch(() => []);
      // The picker was open for a while; ask about what is true now.
      const ids = this.accountRestartTargets(paneIds).map((p) => p.id);
      if (ids.length === 0) return;
      const text = [
        fill(t("account.restartIntro"), { n: String(ids.length) }),
        ...this.restartAgentNotes(ids, detected),
      ].join("\n\n");
      const answer = await askChoice(text, null, [
        { id: "later", label: t("account.restartLater") },
        { id: "now", label: t("account.restartNow"), primary: true },
      ]);
      if (answer?.id !== "now") return;
      for (const id of ids) {
        // Re-read after every await: the pane may be closed, exited, changed
        // account again, or have a different agent by now.
        if (this.accountRestartTargets([id]).length === 0) continue;
        await this.restartPane(id, detected);
      }
    } finally {
      this.accountRestartAsking = false;
    }
  }

  /// Replace `paneId`'s shell with a fresh one under its configured account,
  /// starting its lead agent again (fresh conversation: it belongs to the old
  /// account) or, with no agent or no launcher for it, the pane's own startup
  /// command. A failure is a toast; the configured account stays as chosen.
  private async restartPane(paneId: Uuid, detected: readonly DetectedAgent[]): Promise<boolean> {
    const pane = this.findPaneById(paneId);
    if (!(pane instanceof TerminalPane)) return false;
    const lead = this._agents[paneId]?.lead;
    const launcher = lead ? this.agentRestartLauncher(paneId, lead.kind, detected) : null;
    const ok = await pane.respawn(accountRestartCommand(!!lead, launcher).command);
    if (!ok) showToast(fill(t("account.restartFailed"), { pane: this.tabLabelFor(paneId) }));
    return ok;
  }

  /// "Restart terminal" (context menu, palette): always confirms, since it
  /// closes whatever runs in the terminal.
  async restartTerminal(paneId: Uuid): Promise<void> {
    if (!(this.findPaneById(paneId) instanceof TerminalPane)) return;
    const detected = await api.detectAgents().catch(() => []);
    const text = [t("account.restartPlain"), ...this.restartAgentNotes([paneId], detected)].join("\n\n");
    if (!(await askConfirm(text, t("account.restartNow")))) return;
    await this.restartPane(paneId, detected);
  }

  restartTerminalFocused(): void {
    const id = this.activePaneId();
    if (id) void this.restartTerminal(id);
  }

  /// "Switch account...": pick another account, then close the pane's agent,
  /// respawn the pane's shell under that account (the same `setPaneAccount` +
  /// `spawn_pane` env path as a manual account change, which also reconciles
  /// the hooks) and start the same agent CLI as a fresh session. A transcript
  /// belongs to its account folder, so nothing is copied or resumed.
  async switchAccountFor(paneId: Uuid): Promise<void> {
    const pane = this.findPaneById(paneId);
    const alert = this.quotaAlerts.get(paneId);
    if (!(pane instanceof TerminalPane) || !alert) return;
    const agent = agentDisplayName(alert.kind);
    const detected = await api.detectAgents().catch(() => []);
    const command = this.agentRestartLauncher(paneId, alert.kind, detected);
    if (!command) {
      showToast(fill(t("quota.noLauncher"), { agent }));
      return;
    }
    const cwd = (await api.getPaneCwd(paneId).catch(() => null)) ?? this.getPaneSpec(paneId)?.cwd ?? null;
    const choice = await askSwitchAccount({
      pane: this.tabLabelFor(paneId),
      agent,
      options: alert.options,
      nameOf: (id) => this.accountNameOf(id),
      colorOf: (id) => normalizeColor(this.accounts.find((a) => a.id === id)?.color ?? ""),
      command,
      note: handoffNote({ cwd, branch: null }),
    });
    if (!choice) return;
    const lead = this._agents[paneId]?.lead;
    if (!lead) {
      showToast(t("quota.noLeadNow"));
      return;
    }
    if (lead.status === "working" || lead.status === "waiting") {
      const ok = await askConfirm(
        fill(t("quota.confirmBusy"), { agent, account: this.accountNameOf(choice.account) }),
        t("quota.ok"),
      );
      if (!ok) return;
    }
    // The respawn reads the account from the spec, so set it first and put
    // the previous one back if the shell did not actually restart.
    const previous = this.getPaneSpec(paneId)?.account ?? "";
    this.setPaneAccount(paneId, choice.account);
    const handoff: Handoff | null = choice.handoff
      ? { text: choice.handoff, startedAt: Date.now(), respawnedAt: null, seenGone: false }
      : null;
    if (handoff) {
      this.handoffs.set(paneId, handoff);
      this.syncQueueTimer();
    }
    // Typed once; the pane's saved startup command is left as it was.
    const restarted = await pane.respawn(command);
    if (!restarted) {
      if (handoff && this.handoffs.get(paneId) === handoff) this.handoffs.delete(paneId);
      this.setPaneAccount(paneId, previous);
      this.syncQueueTimer();
      showToast(fill(t("quota.switchFailed"), { account: this.accountNameOf(choice.account) }));
      this.recomputeQuota();
      return;
    }
    showToast(fill(t("quota.switched"), { agent, account: this.accountNameOf(choice.account) }));
    if (handoff) handoff.respawnedAt = Date.now();
    this.recomputeQuota();
  }

  /// Move a hand-off note into the pane's prompt queue once the restarted
  /// agent shows up (see `handoffStep`: never the old lead lingering after
  /// the kill). The queue then delivers it when the agent is idle.
  private pumpHandoffs(): void {
    const now = Date.now();
    for (const [id, h] of this.handoffs) {
      const step = handoffStep(h, !!this._agents[id]?.lead, this.agentSnapshotAt, now);
      if (step === "wait") continue;
      this.handoffs.delete(id);
      if (step === "queue" && this.promptQueues.add(id, h.text) >= 0) this.queueChanged(id);
    }
    this.syncQueueTimer();
  }

  /// Every pane in attention/done across hydrated workspaces, attention first.
  inboxItems(): InboxItem[] {
    const labels = this.inboxLabels();
    const rows: InboxCandidate[] = [];
    for (const cache of this.paneCaches.values()) {
      for (const id of cache.keys()) {
        const item = this.buildInboxItem(id, labels);
        if (item) rows.push(item);
      }
    }
    return buildInbox(rows);
  }

  /// Recently read items with labels resolved now; panes that no longer exist
  /// are skipped.
  readHistory(): ReadItem[] {
    const labels = this.inboxLabels();
    const out: ReadItem[] = [];
    for (const e of this.readHistoryLog.list()) {
      const wsId = this.workspaceOfPane(e.paneId);
      if (wsId === null) continue;
      const ws = this.config.workspaces.find((w) => w.id === wsId);
      const spec = ws ? findPanelSpec(ws, e.paneId) : null;
      if (!ws || !spec) continue;
      out.push({
        ...e,
        wsLabel: formatWorkspaceLabel(wsId, ws.name ?? null, this.workspacePosition(wsId)),
        paneLabel: paneLabel(spec, labels),
      });
    }
    return out;
  }

  /// Jump to the next pane that needs the user. The target is computed before
  /// `focusPane`, because focusing clears the status the inbox is built from.
  focusNextAttention(): boolean {
    const target = nextAttention(this.inboxItems(), this.focusedPaneId);
    if (!target) return false;
    void this.focusPane(target);
    return true;
  }

  /// Take a new backend snapshot. A lead that just started waiting on the
  /// user raises its pane to `attention`, unless the user is already looking
  /// at that exact pane (same bar as the bell notification).
  applyAgents(raw: AgentSnapshot): void {
    // A new turn may have begun, and even ended, since the last heartbeat: it
    // counts from "working", or its end would go unnoticed.
    for (const id of this.interrupted) {
      const [a, b] = [this.rawAgents[id]?.lead, raw[id]?.lead];
      const moved = a?.status !== b?.status || a?.tool !== b?.tool;
      if (this.newTurnAfterStop(id) || (moved && !this.screenInterrupted(id))) this.interrupted.delete(id);
    }
    this._agents = settleInterrupted(this.rawAgents, this.interrupted);
    this.rawAgents = raw;
    for (const id of this.interrupted) if (!mayBeInterrupted(raw, id)) this.interrupted.delete(id);
    const next = settleInterrupted(raw, this.interrupted);
    for (const id of newlyWaitingPanes(this._agents, next)) {
      if (this.isWatching(id)) continue;
      const pane = this.findPaneById(id);
      if (pane instanceof TerminalPane) pane.markWaiting();
    }
    // An agent that is no longer waiting takes back the attention it raised
    // (the phone, a hook-side answer or an interrupt never type the Enter
    // that would have cleared it).
    for (const [id, agents] of Object.entries(next)) {
      if (agents.lead?.status !== "waiting") this.staleWaiting.forget(id);
    }
    for (const id of noLongerWaitingPanes(this._agents, next)) {
      const pane = this.findPaneById(id);
      if (pane instanceof TerminalPane) pane.markWaitingCleared();
    }
    this.noteAgentTransitions(this._agents, next);
    this.announceStatuses(this._agents, next);
    for (const e of claudeTurnEnds(this._agents, next)) {
      // Stopped, not answered: nothing to hand to a linked agent.
      if (this.interrupted.has(e.paneId)) continue;
      paneEvents.emit({ kind: "agent-turn-ended", paneId: e.paneId, agent: e.agent, at: Date.now() });
    }
    // Arrival time says nothing about when the process list was sampled, so
    // only the scan heartbeat (`noteAgentScan`) advances `agentSnapshotAt`.
    for (const id of Object.keys(this._agents)) {
      if (this._agents[id]?.lead?.kind === "codex" && next[id]?.lead?.kind !== "codex") this.codexTurns.reset(id);
    }
    const gone = Object.keys(this._agents).filter((id) => !next[id]);
    this._agents = next;
    for (const id of [...Object.keys(next), ...gone]) this.observeForLinks(id);
    this.linkCtl.agentsChanged();
    this.syncChatViews();
    // The remote menu ids' status generation moves with every snapshot's raw
    // lead status/tool (not the attention-coerced one, not the coalesced
    // tree change).
    this.remoteMenus?.observeAgents(next);
    this.notifyTree();
    this.recomputeQuota();
    this.syncQuotaWatch();
    this.pumpHandoffs();
    // `observe` otherwise runs only inside `claim`: a pane whose queue was
    // empty while its agent worked would keep `awaitWork` and make the next
    // delivery wait REARM_MS.
    for (const id of [...Object.keys(next), ...gone]) this.promptQueues.observe(id, this.queuePhaseOf(id));
    for (const id of this.promptQueues.queuedPanes()) this.pumpQueue(id);
  }

  /// Tell the link teacher which agent leads the pane now.
  private observeForLinks(id: Uuid): void {
    this.linkCtl.teacher.observe(id, this._agents[id]?.lead?.kind ?? null, () => {
      const pane = this.findPaneById(id);
      return !(pane instanceof TerminalPane) || pane.startedAgentItself;
    });
  }

  private screenInterrupted(id: Uuid): boolean {
    const pane = this.findPaneById(id);
    return pane instanceof TerminalPane && screenInterrupted(pane.screenTail(INTERRUPT_ROWS));
  }

  /// Counted as stopped, but its screen shows a turn running again.
  private newTurnAfterStop(id: Uuid): boolean {
    if (!this.interrupted.has(id)) return false;
    const pane = this.findPaneById(id);
    return pane instanceof TerminalPane && screenRunning(pane.screenTail(INTERRUPT_ROWS));
  }

  /// Look for Claudes stopped by Escape, on the scan heartbeat.
  private checkInterrupted(): void {
    let changed = false;
    for (const id of Object.keys(this.rawAgents)) {
      // Once settled it stays so until a new turn shows.
      const was = this.interrupted.has(id);
      const seen = mayBeInterrupted(this.rawAgents, id) && !this.newTurnAfterStop(id) && (was || this.screenInterrupted(id));
      if (seen) this.interruptSeen.observe(id, true, Date.now());
      else this.interruptSeen.forget(id);
      const now = seen && (was || this.interruptSeen.stable(id));
      if (now === this.interrupted.has(id)) continue;
      if (now) this.interrupted.add(id);
      else this.interrupted.delete(id);
      changed = true;
    }
    if (changed) this.applyAgents(this.rawAgents);
  }

  /// Say "<pane> is waiting" / "<pane> finished" through the live region.
  private announceStatuses(prev: AgentSnapshot, next: AgentSnapshot): void {
    for (const a of statusAnnouncements(prev, next)) {
      const wsId = this.workspaceOfPane(a.paneId);
      const ws = wsId === null ? null : this.config.workspaces.find((w) => w.id === wsId);
      const spec = ws ? findPanelSpec(ws, a.paneId) : null;
      if (!spec) continue;
      announce(fill(t(a.kind === "waiting" ? "a11y.live.waiting" : "a11y.live.done"), { pane: paneLabel(spec, this.inboxLabels()) }));
    }
  }

  /// The backend finished a process scan (whether or not the agents changed).
  /// `sampledAtMs`: when it read the process list (epoch ms), not when this
  /// event arrived; a scan sampled before a paste cannot vouch for the lead
  /// afterwards.
  noteAgentScan(sampledAtMs: number): void {
    // The heartbeat still arrives while the window is hidden, which throttles
    // the panes' own 1 s status timers: step every status machine from here
    // too (time-based, idempotent), then let the remote side evaluate.
    for (const cache of this.paneCaches.values()) {
      for (const pane of cache.values()) if (pane instanceof TerminalPane) pane.tickStatus();
    }
    this.checkInterrupted();
    // A trust screen that cleared changes nothing else.
    this.syncChatViews();
    this.wakeRemote();
    if (Number.isFinite(sampledAtMs) && sampledAtMs > this.agentSnapshotAt) {
      this.agentSnapshotAt = sampledAtMs;
      this.pumpHandoffs();
      for (const id of this.promptQueues.queuedPanes()) this.pumpQueue(id);
    }
  }

  /// Switch to the workspace owning `paneId` (hydrating it if never visited)
  /// and focus that pane. Used by the tree's pane and agent rows.
  async focusPane(paneId: Uuid): Promise<void> {
    const wsId = workspaceIdOfPane(this.config.workspaces, paneId);
    if (wsId === null) return;
    if (wsId !== this.activeId) await this.activate(wsId);
    const ws = this.active;
    const canvas = this.canvases.get(wsId);
    // Bring it forward and on screen; while another panel is fullscreen the
    // fullscreen follows (the target would otherwise stay hidden).
    if (raisePanel(ws, paneId)) {
      this.renderWorkspace(ws);
      this.persistDebounced();
    }
    if (canvas && canvas.fullscreenId() !== null && canvas.fullscreenId() !== paneId) {
      canvas.setFullscreen(paneId);
    }
    canvas?.ensureVisible(paneId);
    this.paneCaches.get(wsId)?.get(paneId)?.focus();
  }

  /// "Workspace › pane — agent" for the picker that chooses which agent
  /// receives a review.
  paneChoiceLabel(paneId: Uuid): string {
    const wsId = this.workspaceOfPane(paneId);
    const ws =
      wsId === null
        ? ""
        : formatWorkspaceLabel(wsId, this.getWorkspaceName(wsId), this.workspacePosition(wsId));
    const agent = this._agents[paneId]?.lead?.kind ?? "";
    return `${ws} › ${this.tabLabelFor(paneId)}${agent ? ` — ${agent}` : ""}`;
  }

  /// The kind of agent leading `paneId` right now ("claude", ...), if any.
  leadKindOf(paneId: Uuid): string | undefined {
    return this._agents[paneId]?.lead?.kind;
  }

  /// Paste `text` into a pane running an agent and focus it. `gone` when the
  /// pane is not a live terminal, has no lead agent, or (with `expectKind`)
  /// its agent is no longer of that kind; `waiting` while the agent is on a
  /// permission prompt or a dialog is showing, where a pasted block would
  /// answer it; `no-paste` when the app has not turned bracketed paste on;
  /// `failed` when a paste write was rejected. Nothing is written on a refusal.
  /// `sent`: pasted and Enter written. `pasted`: pasted, no Enter (`submit`
  /// was false, or the Enter was withheld because the agent changed or no
  /// agent snapshot newer than the paste confirmed it). The Enter is
  /// re-checked against the same conditions right before it is written.
  ///
  /// `origin` says who the work came from and what kind it is. Nothing reads
  /// it; it is reserved for link deliveries.
  async sendToPane(
    paneId: Uuid,
    text: string,
    submit: boolean,
    expectKind?: string,
    origin?: SendOrigin,
    /// Whether to switch to the pane afterwards. Default: only when it is in
    /// the workspace already on screen; a send to another workspace stays in
    /// the background and raises a toast that jumps there.
    focus?: boolean,
    /// Epoch ms after which Enter must not be written (a remote command whose
    /// request the backend has already answered `timeout`): a paste that is
    /// in by then stays unsubmitted, so a phone told "no answer" cannot find
    /// the prompt running anyway.
    notAfterMs?: number,
    /// Saved pictures and files from a phone's prompt (absolute paths): each
    /// is typed as a quoted path, like a local image paste, before `text`.
    /// Nothing is written when any path cannot be typed into this pane's shell.
    attachments?: readonly string[],
    /// No focus change and no toast (the chat view shows the outcome itself).
    quiet?: boolean,
    /// A CLI command (`/model`), not a prompt: no turn is marked started.
    command?: boolean,
  ): Promise<"sent" | "pasted" | "waiting" | "no-paste" | "gone" | "failed"> {
    void origin;
    // Only a prompt with an Enter to come can be overtaken by a Stop.
    const delivery = newDelivery();
    // The phase the chat and the phone see: a process lead's status is always idle.
    delivery.working = this.remoteHost().phase(paneId) === "working";
    if (submit && !command) this.deliveries.set(paneId, delivery);
    try {
      const r = await this.sendNow(delivery, paneId, text, submit, expectKind, focus, notAfterMs, attachments, quiet, command);
      // The CLI takes it up by itself: nothing queued may overtake it.
      if (r === "sent" && delivery.working && !command) this.promptQueues.directSent(paneId);
      return r;
    } finally {
      delivery.end();
    }
  }

  private async sendNow(
    delivery: Delivery,
    paneId: Uuid,
    text: string,
    submit: boolean,
    expectKind?: string,
    focus?: boolean,
    notAfterMs?: number,
    attachments?: readonly string[],
    quiet?: boolean,
    command?: boolean,
  ): Promise<"sent" | "pasted" | "waiting" | "no-paste" | "gone" | "failed"> {
    const pane = this.findPaneById(paneId);
    if (!(pane instanceof TerminalPane)) return "gone";
    const inTime = (): boolean => notAfterMs === undefined || Date.now() < notAfterMs;
    const lead = () => this.pageLead(paneId);
    const fit = (): "gone" | "waiting" | null => {
      const l = lead();
      if (!l || (expectKind !== undefined && l.kind !== expectKind)) return "gone";
      return l.status === "waiting" ? "waiting" : null;
    };
    const refusal = fit();
    if (refusal) return refusal;
    // A dialog (trust, select menu) needs the user: a paste could answer it.
    if (pane.screenBlock() !== null) return "waiting";
    if (!(await this.clearRestored(paneId, pane, notAfterMs))) return "waiting";
    // That can take a second: the agent may have left.
    const later = fit();
    if (later) return later;
    const clearable = clearsOnCtrlC(lead()?.kind);
    if (delivery.stopped) {
      delivery.restored = text;
      return "waiting";
    }
    if (attachments && attachments.length > 0) {
      // The same readiness a text paste needs, checked before anything is typed.
      if (!pane.bracketedPaste) return "no-paste";
      const exe = this.paneShellExecutable(paneId);
      // A torn paste from earlier must not break this prompt's flush.
      pane.clearPasteFailed();
      let typed = false;
      const sent = await sendRemoteAttachments({
        paths: attachments,
        family: shellFamilyFromExecutable(exe),
        wsl: isWslExecutable(exe),
        text,
        write: (d) => {
          typed = true;
          return pane.writeRaw(d);
        },
        sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
        inTime,
        stillFit: () => fit() === null && pane.screenBlock() === null,
        pasteText: (s) => pane.pasteText(s),
        flushed: () => pane.pasteFlushed(),
      });
      // The chat keeps a failed message for another try, which would type the
      // paths that did go in a second time.
      if (sent === "failed" || sent === "no-paste") return quiet && typed ? "pasted" : sent;
      // The deadline passed after the paths: they stay typed, unsubmitted.
      if (sent === "late") return "pasted";
    } else {
      // Past its time, nothing is even pasted.
      if (!inTime()) return "waiting";
      if (!pane.pasteText(text)) return "no-paste";
      // Torn: part of it is in the input, so the chat must not send it again.
      if (!(await pane.pasteFlushed())) return quiet ? "pasted" : "failed";
    }
    if (quiet) {
      // Nothing to show or switch.
    } else if (shouldFocusAfterSend(focus, this.workspaceOfPane(paneId), this.activeId)) {
      await this.focusPane(paneId);
    } else {
      showToast(fill(t("toast.sentTo"), { pane: this.tabLabelFor(paneId) }), () => void this.focusPane(paneId));
    }
    if (!submit) return "pasted";
    const ready = (): boolean => fit() === null && pane.screenBlock(text || undefined, true) === null;
    // The box with the paste in it: a CLI may collapse a long one, and paths
    // of attachments precede the text.
    let pasted: string | null = null;
    const enter = (): Promise<boolean> =>
      pane.submitAfterPaste(
        300,
        () => {
          if (delivery.working && ready()) pasted = pane.inputBoxText() || pasted;
          return !(delivery.stopped && clearable) && inTime() && ready();
        },
        () => this.agentSnapshotAt,
        command,
        () => (delivery.enteredAt = Date.now()),
      );
    let entered = await enter();
    // A working agent can open a permission prompt between paste and Enter.
    if (!entered && delivery.working && (await this.dialogPassed(delivery, paneId, pane, [text, pasted], ready, inTime))) {
      entered = await enter();
    }
    if (entered) return "sent";
    // Stopped behind a dialog: the Escape goes first, so the box can be cleared.
    if (delivery.stopped && delivery.working && !ready()) {
      delivery.escaped = true;
      interrupt(this.remoteHost(), paneId);
    }
    if (delivery.stopped && (await this.clearCancelled(paneId, pane, notAfterMs))) {
      delivery.restored = text;
      return "waiting";
    }
    return "pasted";
  }

  /// Wait out a dialog that kept the Enter back. True once it is gone and the
  /// box still shows the text or what it held after the paste; false when nothing is in the way (something else
  /// withheld it), on Stop, at the deadline, when the agent or pane goes, or
  /// when the user types into the pane. Nothing is written here.
  private async dialogPassed(
    delivery: Delivery,
    paneId: Uuid,
    pane: TerminalPane,
    [text, pasted]: readonly [string, string | null],
    ready: () => boolean,
    inTime: () => boolean,
  ): Promise<boolean> {
    if (ready()) return false;
    const typed = pane.userInputAt;
    const over = (): boolean =>
      delivery.stopped ||
      !inTime() ||
      this.findPaneById(paneId) !== pane ||
      !this.pageLead(paneId) ||
      pane.userInputAt !== typed;
    const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
    while (!ready()) {
      if (over()) return false;
      await sleep(200);
    }
    // The box is drawn again a moment after the dialog closes.
    for (let i = 0; i < 10 && !over(); i++) {
      const box = pane.inputBoxText();
      if (box !== null && ((box !== "" && box === pasted) || isRestoredPrompt(box, text))) return true;
      await sleep(100);
    }
    return false;
  }

  /// Terminal panes (any workspace) whose directory is inside `dir`. The
  /// containment test is the backend's (`ypath` keys, rule 15).
  async terminalPanesWithin(dir: string): Promise<{ id: Uuid; hasAgent: boolean; shell: ShellFamily }[]> {
    const found: { id: Uuid; cwd: string; shell: string }[] = [];
    for (const [wsId, cache] of this.paneCaches) {
      const ws = this.config.workspaces.find((w) => w.id === wsId);
      if (!ws) continue;
      for (const [id, pane] of cache) {
        if (!(pane instanceof TerminalPane)) continue;
        const spec = findPanelSpec(ws, id);
        const cwd = (await api.getPaneCwd(id).catch(() => null)) ?? spec?.cwd ?? null;
        if (cwd) found.push({ id, cwd, shell: spec?.shell ?? "" });
      }
    }
    if (found.length === 0) return [];
    let inside: boolean[];
    try {
      inside = await fsApi.pathsWithin(dir, found.map((f) => f.cwd));
    } catch {
      return [];
    }
    return found
      .filter((_, i) => inside[i])
      .map((f) => ({
        id: f.id,
        hasAgent: !!this._agents[f.id]?.lead,
        shell: shellFamilyFromExecutable(this.shells.find((s) => s.name === f.shell)?.executable),
      }));
  }

  /// Resolves when the terminal pane `paneId` (just spawned) has shown its
  /// first prompt, or after the 10 s cap.
  async waitForFirstPrompt(paneId: Uuid): Promise<void> {
    const pane = this.findPaneById(paneId);
    if (pane instanceof TerminalPane) await pane.waitForFirstPrompt();
  }

  /// The shell family of pane `paneId`'s configured shell (for quoting).
  paneShellFamily(paneId: Uuid): ShellFamily {
    return shellFamilyFromExecutable(this.paneShellExecutable(paneId));
  }

  /// The executable of pane `paneId`'s configured shell, if known.
  private paneShellExecutable(paneId: Uuid): string | undefined {
    for (const [wsId] of this.paneCaches) {
      const ws = this.config.workspaces.find((w) => w.id === wsId);
      const spec = ws ? findPanelSpec(ws, paneId) : null;
      if (spec) return this.shells.find((s) => s.name === spec.shell)?.executable;
    }
    return undefined;
  }

  /// Type `text` into a plain shell pane WITHOUT pressing Enter, as a bracketed
  /// paste. Refused (never written) for text holding a control character (it
  /// could act as Enter or an escape sequence), a pane running an agent, a
  /// command or a dialog, and a pane whose app has not turned bracketed paste
  /// on (a program that is not a line editor).
  async typeIntoShell(
    paneId: Uuid,
    text: string,
  ): Promise<"ok" | "control" | "busy" | "no-paste" | "gone" | "failed"> {
    const pane = this.findPaneById(paneId);
    if (!(pane instanceof TerminalPane)) return "gone";
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) return "control";
    if (this._agents[paneId]?.lead || pane.status === "running" || pane.screenBlock() !== null) {
      return "busy";
    }
    if (!pane.bracketedPaste || !pane.pasteText(text)) {
      // A shell with no bracketed paste (cmd, say): the one fixed merge
      // command may go as plain keystrokes once the prompt is provably back.
      if (!(await pane.typePlain(text, this.paneShellExecutable(paneId)))) return "no-paste";
    } else if (!(await pane.pasteFlushed())) {
      return "failed";
    }
    await this.focusPane(paneId);
    return "ok";
  }

  /// Directory of the focused pane: the live cwd when the shell reports one,
  /// else the saved one. Null when there is no focused pane or no directory.
  async focusedCwd(): Promise<string | null> {
    const id = this.activePaneId();
    if (!id) return null;
    try {
      const live = await api.getPaneCwd(id);
      if (live) return live;
    } catch {
      /* not spawned yet or no OSC 7: use the saved cwd */
    }
    return this.getPaneSpec(id)?.cwd || null;
  }

  get agentTracking(): boolean {
    return this.config.agent_tracking ?? false;
  }

  /// The first-run card (src/onboarding): a missing value reads as dismissed.
  get firstRunDismissed(): boolean {
    return this.config.first_run_dismissed !== false;
  }

  setFirstRunDismissed(dismissed: boolean): void {
    this.config.first_run_dismissed = dismissed;
    this.persistDebounced();
  }

  /// Install/remove the Claude Code hooks, then record the choice. Rejects
  /// (setting unchanged) if the backend couldn't write settings.json.
  async setAgentTracking(enabled: boolean): Promise<HookDirIssue[]> {
    const issues = await api.setAgentTracking(enabled);
    this.config.agent_tracking = enabled;
    this.persistDebounced();
    // The workspace panel's "tracking is off" hint keys off this.
    this.notifyTree();
    return issues;
  }

  /// The window was hidden to the tray (`ymux://main-hidden`): nothing in it
  /// is on screen, whether or not the webview saw a DOM `blur`.
  noteWindowHidden(): void {
    this.windowFocused = false;
  }

  /// The window was shown again (`ymux://main-shown`, after the backend
  /// focused it; or `visibilitychange` → visible, with `document.hasFocus()`).
  /// Needed because a native `set_focus` often raises no DOM `focus` in
  /// WebView2, which would leave every pane counted unseen.
  noteWindowShown(focused: boolean): void {
    this.windowFocused = focused;
  }

  /// Can the user see pane `paneId` right now — window focused and its
  /// workspace the visible one? This drives the *status* classification
  /// (`done` = you saw it finish, `attention` = you didn't) and how long a
  /// `done` marker is held.
  ///
  /// Deliberately does NOT require the pane to be the focused one: every pane
  /// in a split is on screen simultaneously, so keyboard focus says nothing
  /// about whether the user saw it. Nor can the pane's own `isFocused` flag
  /// stand in — nothing lowers it when the user switches workspaces or
  /// alt-tabs away, which is exactly how an agent finishing out of sight used
  /// to get classified as `done`.
  private isPaneVisible(paneId: Uuid): boolean {
    if (!this.windowFocused) return false;
    if (this.workspaceOfPane(paneId) !== this.activeId) return false;
    // A panel off screen, under a card, or behind a fullscreen one is not
    // seen. Without this an agent finishing there would be scored "the user
    // saw it finish" (`done`) instead of raising `attention`.
    const canvas = this.canvases.get(this.activeId);
    const panel = panelList(this.active).find((p) => p.spec.id === paneId);
    if (!canvas || !panel) return false;
    return isPanelShown({
      v: canvas.view(),
      r: { x: panel.x, y: panel.y, w: panel.w, h: panel.h },
      area: canvas.areaSize(),
      baseFontPx: this.fontSize,
      fullscreenId: canvas.fullscreenId(),
      id: paneId,
    });
  }

  /// Stricter: is the user looking at *this exact pane*? Gates the OS
  /// notification and beep, where the bar is higher — being able to see a
  /// pane in a corner of a split is not a reason to swallow the alert that
  /// the thing you launched has finished.
  private isWatching(paneId: Uuid): boolean {
    return this.isPaneVisible(paneId) && this.focusedPaneId === paneId;
  }

  /// Which workspace owns pane `paneId`, or null if it isn't in any live cache.
  private workspaceOfPane(paneId: Uuid): number | null {
    for (const [wsId, cache] of this.paneCaches) {
      if (cache.has(paneId)) return wsId;
    }
    return null;
  }

  /// Look up a live `Pane` instance by id across every workspace's cache
  /// (the focused pane may belong to a currently-hidden workspace).
  private findPaneById(paneId: Uuid): Pane | undefined {
    for (const cache of this.paneCaches.values()) {
      const pane = cache.get(paneId);
      if (pane) return pane;
    }
    return undefined;
  }

  /// Repaint pane `id`'s status border + tooltip. Called whenever a
  /// TerminalPane's derived status (idle/running/done/attention) changes.
  private applyPaneStatusClass(id: Uuid, status: PaneStatus): void {
    const el = this.host.querySelector<HTMLElement>(`.pane[data-pane-id="${id}"]`);
    if (!el) return;
    el.classList.remove(
      "pane--status-idle",
      "pane--status-running",
      "pane--status-done",
      "pane--status-attention",
    );
    el.classList.add(`pane--status-${status}`);
    // "idle" has no dedicated i18n key (it's the common resting state) — leave
    // the tooltip empty rather than showing the raw translation key.
    el.title = status === "idle" ? "" : t(`status.${status}`);
    // The status line of a chat panel is drawn on the title bar.
    const bar = el.closest(".canvas-panel")?.querySelector<HTMLElement>(".canvas-panel__bar");
    if (bar) bar.title = el.title;
  }

  /// Highest-priority pane status among all live panes in workspace `wsId`
  /// (attention > running > done > idle). Drives the workspace tab's status
  /// dot colour.
  workspaceStatus(wsId: number): PaneStatus {
    const cache = this.paneCaches.get(wsId);
    if (!cache) return "idle";
    let sawRunning = false;
    let sawDone = false;
    for (const id of cache.keys()) {
      const status = this.paneStatus.get(id) ?? "idle";
      if (status === "attention") return "attention";
      if (status === "running") sawRunning = true;
      else if (status === "done") sawDone = true;
    }
    if (sawRunning) return "running";
    if (sawDone) return "done";
    return "idle";
  }

  /// Handle a bell / OSC 9 "attention" signal from a terminal pane — the way a
  /// long-running CLI (claude/codex/gemini) says it finished. Suppressed when
  /// the user is already watching the pane (focused pane, active workspace,
  /// focused window); otherwise fires an OS notification and beeps. The visual
  /// "needs attention" indicator itself is owned entirely by
  /// `PaneStatusMachine`/`pane--status-attention`/`ws-dot--attention` (v0.8.19's
  /// unified 4-state status system) — this handler no longer touches the DOM
  /// directly, it only gates the notification/beep side effects.
  private handleAttention(paneId: Uuid, message: string | null): void {
    if (!this.config.notify_on_bell) return;
    const wsId = this.workspaceOfPane(paneId);
    if (wsId === null) return;

    if (this.isWatching(paneId)) return;

    // OS notification + sound.
    const name = this.getWorkspaceName(wsId);
    const label = formatWorkspaceLabel(wsId, name, this.workspacePosition(wsId));
    const trimmed = message?.trim();
    const body =
      trimmed && trimmed.length > 0
        ? trimmed
        : t("notify.paneDone").replace("{ws}", label);
    void api.notify(t("notify.title"), body).catch(() => {});
    beep();
  }

  /// Move focus to the next / previous panel in reading order (top to bottom,
  /// left to right), bringing it on screen.
  cycleFocus(delta: 1 | -1): void {
    const ws = this.active;
    const canvas = this.canvases.get(ws.id);
    const list = canvas?.isSplit() ? canvas.tileOrder().map((id) => ({ id })) : readingOrder(ws);
    if (list.length === 0) return;
    const idx = Math.max(
      0,
      list.findIndex((p) => p.id === this.focusedPaneId),
    );
    const next = list[(idx + delta + list.length) % list.length];
    void this.focusPane(next.id);
  }

  /// Called from the window resize listener to refit every live terminal in
  /// the active workspace.
  refitActive(): void {
    this.canvases.get(this.activeId)?.refitAll();
  }

  /// Subscribe to active-pane changes. Returns the unsubscribe function.
  onActivePaneChange(cb: () => void): () => void {
    this.activePaneListeners.add(cb);
    return () => {
      this.activePaneListeners.delete(cb);
    };
  }

  private notifyActivePaneChange(): void {
    for (const cb of this.activePaneListeners) cb();
  }

  /// See `pickActivePaneId`. While a panel is fullscreen it is the only one
  /// the user works in, so the file dock follows it, not a hidden terminal.
  activePaneId(): Uuid | null {
    const ws = this.active;
    const fs = this.canvases.get(ws.id)?.fullscreenId() ?? null;
    return pickActivePaneId(
      fs ? [fs] : readingOrder(ws).map((s) => s.id),
      this._focusedPaneId,
    );
  }

  /// Give keyboard focus back to `activePaneId()`. Used when the file dock
  /// closes while it held focus. The pane is always in the active
  /// workspace, so `focusPane` never switches workspaces here.
  focusActivePane(): void {
    const id = this.activePaneId();
    if (id) void this.focusPane(id);
  }

  /// Type dropped file `paths` into whichever terminal pane sits under the
  /// given viewport point, focusing it first, each path quoted for that
  /// pane's shell. Used by the file drag-and-drop handler so a drop lands in
  /// the pane the user aimed at rather than the focused one. Non-terminal
  /// panes (browser) and points outside any pane are ignored.
  dropPathsAt(clientX: number, clientY: number, paths: readonly string[]): void {
    const paneId = dropTargetId(document.elementFromPoint(clientX, clientY));
    if (!paneId) return;
    const pane = this.paneCaches.get(this.activeId)?.get(paneId);
    if (!(pane instanceof TerminalPane)) return;
    pane.focus();
    pane.typePaths(paths);
  }

  /// Save the current config to disk. Debounced by 500 ms so rapid changes
  /// collapse into a single write.
  private persistDebounced(): void {
    // Every layout / pane-metadata mutation funnels through here — the tree follows it.
    this.notifyTree();
    this.scheduleSave();
  }

  /// The debounced save alone, for changes the tree and the remote link do not
  /// show (canvas pan and zoom).
  private scheduleSave(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
    }
    // Through `flush()` so the timer's save is tracked in `inflightSave`
    // (and serialised behind any save already running) — otherwise
    // `flushPendingSave()` could not wait for it.
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, 500) as unknown as number;
  }

  /// Mirror the UI language into `activity.language` so the backend's rule-based
  /// summaries follow it. No-op when unchanged (or the config predates the field).
  setActivityLanguage(lang: string): void {
    const a = this.config.activity;
    if (!a || a.language === lang) return;
    a.language = lang;
    this.persistDebounced();
  }

  // ── Activity log / summarizer / webhooks (Settings -> Activity) ───────────
  // Plain config sections: the backend reads them from the saved config, so
  // each setter just stores and schedules a save. Secrets are NOT here.

  get activityConfig(): ActivityConfig {
    return this.config.activity ?? defaultActivity(getLang());
  }

  setActivityConfig(next: ActivityConfig): void {
    this.config.activity = next;
    this.persistDebounced();
  }

  get summarizerConfig(): SummarizerConfig {
    return this.config.summarizer ?? defaultSummarizer();
  }

  setSummarizerConfig(next: SummarizerConfig): void {
    this.config.summarizer = next;
    this.persistDebounced();
  }

  get webhookDestinations(): readonly WebhookDestination[] {
    return this.config.webhooks ?? [];
  }

  setWebhookDestinations(next: WebhookDestination[]): void {
    this.config.webhooks = next;
    this.persistDebounced();
  }

  /// Display name of a workspace for the activity list; "" when it no longer exists.
  workspaceName(wsId: number): string {
    return this.config.workspaces.find((w) => w.id === wsId)?.name ?? "";
  }

  /// Await any debounced save so the backend's config matches the UI before
  /// it acts on it (spawn_pane resolves account ids against the saved config).
  /// No-op when nothing is pending.
  async flushPendingSave(): Promise<void> {
    if (this.saveTimer === null) await this.inflightSave;
    else await this.flush();
  }

  /// Called after every successful save (settings sync).
  onSaved(listener: () => void): void {
    this.savedListener = listener;
  }

  /// Flush pending save immediately. Used on window close. Saves are
  /// serialised: a new one waits for the one in flight, so two writes can
  /// never land out of order, and it serialises `this.config` only once it
  /// runs, so the later write always carries the newer state. Never rejects.
  async flush(): Promise<boolean> {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const prev = this.inflightSave;
    const p = (async (): Promise<boolean> => {
      if (prev) await prev;
      try {
        await api.saveConfig(this.configForSave());
        this.saveFailureShown = false;
        this.savedListener();
        return true;
      } catch (e) {
        console.error("saveConfig failed", e);
        // Once per failure streak: a save that keeps failing on every
        // keystroke must not stack notices; a later success re-arms it.
        if (!this.saveFailureShown) {
          this.saveFailureShown = true;
          this.notify(fill(t("app.saveFailed"), { error: describeError(e) }));
        }
        return false;
      }
    })();
    this.inflightSave = p;
    const ok = await p;
    if (this.inflightSave === p) this.inflightSave = null;
    return ok;
  }

  /// Show a non-blocking, dismissible notice at the bottom right (replacing
  /// any previous one). For failures the user should know about but that
  /// need no decision — a failed save, a folder that could not be removed.
  notify(message: string): void {
    this.noticeEl?.remove();
    if (this.noticeTimer !== null) window.clearTimeout(this.noticeTimer);
    const box = document.createElement("div");
    box.className = "app-notice";
    box.setAttribute("role", "alert");
    const msg = document.createElement("span");
    msg.className = "app-notice__msg";
    msg.textContent = message;
    const x = document.createElement("button");
    x.type = "button";
    x.className = "app-notice__close";
    x.innerHTML = iconSvg("close", 12);
    x.setAttribute("aria-label", t("settings.close"));
    const dismiss = (): void => {
      if (this.noticeTimer !== null) window.clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
      box.remove();
      if (this.noticeEl === box) this.noticeEl = null;
    };
    x.addEventListener("click", dismiss);
    box.append(msg, x);
    document.body.appendChild(box);
    this.noticeEl = box;
    this.noticeTimer = window.setTimeout(dismiss, 12_000);
  }

  /// Shell profile new panes and workspaces are created with, resolved
  /// against what is actually installed.
  get defaultShell(): string {
    return this.resolveShell(this.config.default_shell);
  }

  /// Replace the default shell used for newly created panes, and persist it.
  /// Two UIs set this — the toolbar picker and Settings → General — so the
  /// one that didn't initiate the change is notified through
  /// `onDefaultShellChange`.
  setDefaultShell(name: string): void {
    if (!this.shells.some((s) => s.name === name)) return;
    if (this.config.default_shell === name) return;
    this.config.default_shell = name;
    this.orderShellsByDefault();
    this.persistDebounced();
    this.onDefaultShellChange?.(name);
  }

  /// Terminal font size in CSS pixels, clamped to the range the backend
  /// model documents. Older configs have no value, hence the fallback.
  get fontSize(): number {
    return clampFontSize(this.config.font_size ?? DEFAULT_FONT_SIZE);
  }

  /// Set the terminal font size, apply it to every live pane, and persist.
  ///
  /// Applies across *all* workspaces, not just the active one: panes stay
  /// alive in the background (that is the whole point of workspaces here), so
  /// skipping the hidden ones would leave them on the old size until they
  /// happened to be rebuilt.
  setFontSize(px: number): void {
    const next = clampFontSize(px);
    if (next === this.fontSize) return;
    this.config.font_size = next;
    for (const cache of this.paneCaches.values()) {
      for (const pane of cache.values()) {
        // The editor follows the same Ctrl +/-/0 (spec §0.6).
        if (pane instanceof TerminalPane || pane instanceof EditorPane) pane.setFontSize(next);
      }
    }
    // Frames re-measure: a terminal's box follows its font. Only workspaces
    // that were opened: sync() on a never-hydrated one would build frames
    // before their panes exist.
    for (const [id, canvas] of this.canvases) if (this.hydrated.has(id)) canvas.sync();
    this.persistDebounced();
    this.onFontSizeChange?.(next);
  }

  /// Nudge the font size by `delta` steps. Used by the zoom shortcuts.
  bumpFontSize(delta: number): void {
    this.setFontSize(this.fontSize + delta);
  }

  /// Ctrl+0: reset the active canvas zoom when it is not 100%, else the font.
  resetZoomOrFont(): void {
    const canvas = this.canvases.get(this.activeId);
    if (canvas && !canvas.isSplit() && canvas.view().zoom !== 1) canvas.resetZoom();
    else this.resetFontSize();
  }

  resetFontSize(): void {
    this.setFontSize(DEFAULT_FONT_SIZE);
  }

  /// Move the configured default to the front of `this.shells`. Every
  /// new-pane path already reads `this.shells[0]`, so ordering the list is
  /// all it takes for the setting to apply everywhere.
  private orderShellsByDefault(): void {
    const name = this.config.default_shell;
    if (!name || !this.shells.some((s) => s.name === name)) return;
    this.shells = [
      ...this.shells.filter((s) => s.name === name),
      ...this.shells.filter((s) => s.name !== name),
    ];
  }
}

// Re-export a helper for the rest of the app. Not used internally but used by
// unit tests and the main module.
export { MAX_WORKSPACES };
// Re-exported so callers that already hold the manager don't need a second
// import path for the bounds.
export { clampFontSize, MIN_FONT_SIZE, MAX_FONT_SIZE, DEFAULT_FONT_SIZE } from "./fontSize";

