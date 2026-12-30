// What the view keeps per conversation it shows: the pane's own, and the
// subagent's that is open. Rows keep their nodes while another one is on
// screen, so going back restores open cards and scroll as they were.

import { emptyConversation, type Conversation, type Row } from "./chatModel";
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
    for (const view of this.views.values()) view.el.remove();
    this.views.clear();
    this.pictures.keep("", new Set());
  }
}
