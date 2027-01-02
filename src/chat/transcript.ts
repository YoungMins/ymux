// What the view keeps per conversation it shows: the pane's own, and the
// subagent's that is open. Rows keep their nodes while another one is on
// screen, so going back restores open cards and scroll as they were.

import { emptyConversation, type Conversation, type Row } from "./chatModel";
import type { ChatItem } from "./host";
import type { Pictures } from "./pictures";
import type { CardContext, ToolGroup } from "./toolCard";
import { h } from "./dom";

export interface RowView {
  el: HTMLElement;
  sig: string;
  group?: ToolGroup;
}

export class Transcript {
  readonly list = h("div", "chat-list");
  conv: Conversation = emptyConversation();
  rows: Row[] = [];
  views = new Map<string, RowView>();
  /// Whole texts fetched by "show all", by item id.
  full = new Map<string, string>();
  /// Command outputs the reader unfolded, by item id.
  unfolded = new Set<string>();
  state: "ok" | "unbound" | "error" | "loading" = "loading";
  stick = true;
  savedTop = 0;
  unseen = false;
  reading = false;
  again = false;
  wantOlder = false;
  search = { open: false, query: "" };
  hits: HTMLElement[] = [];
  hit = -1;
  /// A prompt being paged in (promptBar.ts): one before `anchor`, or at it
  /// when `inclusive`; `jump` goes there once it arrives.
  seek: { anchor: string; inclusive: boolean; jump: boolean } | null = null;
  /// The newest of the reader's prompts that a trim dropped: the prompt bar
  /// names it without paging.
  dropped: ChatItem | null = null;
  /// Looking back found no prompt: as far as the item limit, or the start.
  barren: "cap" | "start" | null = null;
  /// The poll wants new output read before any further older page.
  poll = false;
  /// A subagent's: read to the end after it finished.
  settled = false;

  constructor(
    /// A `ChatSubagent.id`; none for the pane's own conversation.
    readonly sub: string | undefined,
    readonly pictures: Pictures,
    readonly cards: CardContext,
  ) {}

  clear(): void {
    this.conv = emptyConversation();
    this.full.clear();
    this.unfolded.clear();
    this.stick = true;
    this.unseen = false;
    this.seek = null;
    this.dropped = null;
    this.barren = null;
    for (const view of this.views.values()) view.el.remove();
    this.views.clear();
    this.pictures.keep("", new Set());
  }
}
