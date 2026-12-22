// Tool calls as rows on one rail: kind, name, what it works on, the change
// (+n -m), how long it took. Only a failure is loud. Open shows the diff, the
// plan or the first lines of output. A card is built once per call and then
// only updated.

import type { ChatDetail, ChatHost, ChatTodo } from "./host";
import { duration, type ToolRow, type ToolState } from "./chatModel";
import { diffStat, diffView } from "./diffView";
import type { Pictures } from "./pictures";
import { button, h, icon, iconButton, setLabel, tr } from "./dom";
import { fileLabel, toolArgument, toolKind, toolLabel } from "./toolLabel";

/// What Claude Code tells its model when the user stops or declines a tool:
/// instructions to the model, not something to show a person.
const USER_STOP = "The user doesn't want to proceed with this tool use.";

const STATE_KEY: Record<ToolState, string> = {
  running: "chat.tool.running",
  ok: "chat.tool.ok",
  failed: "chat.tool.failed",
  done: "chat.tool.done",
};

export interface CardContext {
  host: ChatHost;
  /// Set for a subagent's conversation.
  sub?: string;
  pictures: Pictures;
  conv: () => string;
  copy: (text: string) => void;
  /// Draws `text` as an answer's markdown.
  markdown: (target: HTMLElement, text: string) => void;
  /// The card grew or shrank.
  resized: () => void;
}

/// "" for a call too short to mention, or with no times recorded.
function took(row: ToolRow): string {
  const ms = row.resultItem && row.item.ts_ms > 0 ? row.resultItem.ts_ms - row.item.ts_ms : 0;
  if (ms < 1000) return "";
  return ms < 10_000 ? `${(Math.floor(ms / 100) / 10).toFixed(1)}s` : duration(ms);
}

export function todoList(todos: readonly ChatTodo[]): HTMLElement {
  const list = h("ul", "chat-todos");
  for (const todo of todos) {
    const li = h("li", `chat-todo chat-todo--${todo.status}`);
    const mark = h("span", "chat-todo__mark");
    if (todo.status === "completed") mark.appendChild(icon("check"));
    const text = h("span", "chat-todo__text", todo.text);
    text.dir = "auto";
    li.append(mark, text);
    list.appendChild(li);
  }
  return list;
}

export class ToolCard {
  readonly element = h("div", "chat-tool");
  private head = h("button", "chat-tool__head");
  private stateMark = h("span", "chat-tool__state");
  private stat = h("span", "chat-tool__stat");
  private time = h("span", "chat-tool__time");
  /// What the row says beside the name.
  private argument: string;
  private error = h("div", "chat-tool__error");
  private body = h("div", "chat-tool__body");
  private open = false;
  private signature = "";
  private bodySignature = "";
  private full = false;
  /// The result "show all" was drawn for.
  private fullFor = "";
  private row: ToolRow;

  constructor(
    row: ToolRow,
    private ctx: CardContext,
  ) {
    this.row = row;
    const tool = row.tool;
    this.element.dataset.item = row.item.id;
    const kind = toolKind(tool.kind, tool.name);
    this.element.dataset.kind = kind;
    this.head.type = "button";
    this.head.setAttribute("aria-expanded", "false");
    const chevron = icon("chevron");
    chevron.classList.add("chat-tool__chevron");
    this.argument = toolArgument(tool.name, row.item.text);
    // A plan update with nothing to say of itself says how far the plan is.
    if (tool.todos && !this.argument) {
      const done = tool.todos.filter((t) => t.status === "completed").length;
      this.argument = tr("chat.plan", { done, total: tool.todos.length });
    }
    // With a file, the row reads "Edit src/file.ts": the path opens the file.
    this.head.append(...toolLabel(kind, tool.name, tool.path ? "" : this.argument));
    this.head.title = this.argument || tool.name;
    const tail = h("span", "chat-tool__tail");
    tail.append(this.stat, this.time, this.stateMark, chevron);
    const top = h("div", "chat-tool__top");
    // The whole row toggles; the button inside is what the keyboard reaches.
    top.addEventListener("click", (e) => {
      if (!(e.target as Element).closest(".chat-tool__path")) this.toggle();
    });
    top.appendChild(this.head);
    if (tool.path) {
      const path = tool.path;
      const others = (tool.diff?.files?.length ?? 1) - 1;
      const open = button("", "chat-tool__path");
      open.append(...fileLabel(path, others));
      setLabel(open, tr("chat.openFile", { path }));
      open.addEventListener("click", () => ctx.host.openFile(path));
      top.appendChild(open);
      top.classList.add("chat-tool__top--file");
    }
    top.appendChild(tail);
    this.body.hidden = true;
    this.error.hidden = true;
    this.element.append(top, this.error, this.body);
    if (tool.plan) this.element.appendChild(this.planBlock(tool.plan, tool.more));
    this.update(row);
  }

  /// The plan to be approved: open, as tall as it is, and foldable.
  private planBlock(plan: string, more: boolean): HTMLElement {
    const box = h("div", "chat-plan");
    const title = button("", "chat-plan__title");
    const chevron = icon("chevron");
    title.append(chevron, h("span", undefined, tr("chat.planTitle")));
    title.setAttribute("aria-expanded", "true");
    const content = h("div", "chat-plan__content");
    const text = h("div", "chat-body");
    text.dir = "auto";
    this.ctx.markdown(text, plan);
    content.appendChild(text);
    if (more) {
      const all = button(tr("chat.showAll"), "chat-btn chat-btn--quiet");
      all.dataset.action = "plan";
      all.addEventListener("click", () => {
        all.disabled = true;
        const gone = (): void => {
          all.textContent = tr("chat.gone");
        };
        void this.ctx.host.detail(this.ctx.conv(), this.row.item.id, this.ctx.sub).then((d) => {
          if (d.result !== "ok") return gone();
          this.ctx.markdown(text, d.text);
          if (d.truncated) content.appendChild(h("div", "chat-tool__meta", tr("chat.truncated")));
          all.remove();
          this.ctx.resized();
        }, gone);
      });
      content.appendChild(all);
    }
    title.addEventListener("click", () => {
      content.hidden = !content.hidden;
      title.setAttribute("aria-expanded", String(!content.hidden));
      this.ctx.resized();
    });
    box.append(title, content);
    return box;
  }

  update(row: ToolRow): void {
    this.row = row;
    // A result that arrived since "show all" must be drawn.
    if (this.full && (row.resultItem?.id ?? "") !== this.fullFor) {
      this.full = false;
      this.bodySignature = "";
    }
    const diff = row.diff;
    const signature = [row.state, row.resultItem?.id ?? "", diff?.added ?? "", diff?.removed ?? ""].join("|");
    if (signature === this.signature) return;
    this.signature = signature;
    this.element.dataset.state = row.state;
    this.stateMark.dataset.state = row.state;
    this.stateMark.replaceChildren();
    setLabel(this.stateMark, tr(STATE_KEY[row.state]));
    this.stateMark.setAttribute("role", "img");
    // Success and "no result" are named for assistive tech only.
    if (row.state === "failed") this.stateMark.append(icon("close"), h("span", undefined, tr("chat.tool.failed")));
    else if (row.state === "running") this.stateMark.appendChild(h("span", "chat-tool__pip"));
    this.time.textContent = took(row);
    this.stat.replaceChildren(...(diff && row.state !== "failed" ? [diffStat(diff.added, diff.removed)] : []));
    // A failure shows its first line without being opened.
    const first = row.state === "failed" ? (row.result?.preview.split("\n").find((l) => l.trim()) ?? "") : "";
    this.error.textContent = first.startsWith(USER_STOP) ? tr("chat.tool.stopped") : first;
    this.error.hidden = first === "" || this.open;
    if (this.open) this.drawBody();
  }

  /// What search looks through, also while closed.
  haystack(): string {
    const r = this.row;
    return [r.item.text, r.tool.name, r.tool.path ?? "", r.result?.preview ?? "", r.tool.plan ?? ""].join("\n").toLowerCase();
  }

  private toggle(): void {
    this.open = !this.open;
    this.head.setAttribute("aria-expanded", String(this.open));
    this.element.classList.toggle("chat-tool--open", this.open);
    this.body.hidden = !this.open;
    this.error.hidden = this.open || this.error.textContent === "";
    if (this.open) this.drawBody();
    this.ctx.resized();
  }

  private drawBody(): void {
    // "Show all" replaced the preview; a later update must not undo it.
    if (this.full) return;
    const { item, tool, result, resultItem, diff } = this.row;
    const signature = `${this.signature}|${resultItem?.id ?? ""}`;
    if (signature === this.bodySignature) return;
    this.bodySignature = signature;
    const parts: HTMLElement[] = [];
    if (diff) parts.push(diffView(diff));
    else if (tool.todos) parts.push(todoList(tool.todos));
    else parts.push(h("pre", "chat-tool__input", this.argument || tool.name));
    if (result?.preview && (!diff || !result.ok)) {
      parts.push(this.output(result.preview.startsWith(USER_STOP) ? tr("chat.tool.stopped") : result.preview));
    }
    if (result && !diff && result.lines > 1) parts.push(h("div", "chat-tool__meta", tr("chat.outputLines", { n: result.lines })));
    const images = resultItem?.images ?? item.images;
    if (images?.length) parts.push(this.ctx.pictures.strip(this.ctx.conv(), images));
    if (tool.more || result?.more || diff?.truncated) {
      const more = button(tr("chat.showAll"), "chat-btn chat-btn--quiet chat-tool__more");
      more.addEventListener("click", () => void this.showAll(more));
      parts.push(more);
    }
    this.body.replaceChildren(...parts);
  }

  private output(text: string): HTMLElement {
    const box = h("div", "chat-tool__output");
    const copy = iconButton("copy", tr("chat.copy"));
    const pre = h("pre", undefined, text);
    copy.addEventListener("click", () => this.ctx.copy(pre.textContent ?? ""));
    box.append(pre, copy);
    return box;
  }

  private async showAll(trigger: HTMLButtonElement): Promise<void> {
    trigger.disabled = true;
    const { item, resultItem, tool, result, diff } = this.row;
    const conv = this.ctx.conv();
    const ask = async (id: string): Promise<ChatDetail> => {
      try {
        return await this.ctx.host.detail(conv, id, this.ctx.sub);
      } catch {
        return { result: "gone" };
      }
    };
    const wantCall = tool.more || (diff !== undefined && diff.truncated && !result?.diff);
    const wantResult = resultItem !== undefined && (result?.more === true || result?.diff?.truncated === true);
    const call = wantCall ? await ask(item.id) : null;
    const out = wantResult ? await ask(resultItem.id) : null;
    if (this.row.resultItem?.id !== resultItem?.id) {
      this.bodySignature = "";
      this.drawBody();
      return;
    }
    const answers = [call, out].filter((d): d is ChatDetail => d !== null);
    if (answers.some((d) => d.result === "gone")) {
      trigger.textContent = tr("chat.gone");
      return;
    }
    const parts: HTMLElement[] = [];
    const change = out?.result === "ok" && out.diff ? out.diff : call?.result === "ok" && call.diff ? call.diff : diff;
    if (change) parts.push(diffView(change));
    else parts.push(call?.result === "ok" ? this.output(call.text) : h("pre", "chat-tool__input", this.argument || tool.name));
    if (out?.result === "ok" && out.text && (!change || !result?.ok)) parts.push(this.output(out.text));
    else if (result?.preview && !change) parts.push(this.output(result.preview));
    if (answers.some((d) => d.result === "ok" && d.truncated)) parts.push(h("div", "chat-tool__meta", tr("chat.truncated")));
    const images = resultItem?.images ?? item.images;
    if (images?.length) parts.push(this.ctx.pictures.strip(conv, images));
    this.full = true;
    this.fullFor = resultItem?.id ?? "";
    this.body.replaceChildren(...parts);
    this.ctx.resized();
  }
}

/// More calls than this in a row fold the earlier ones away.
const FOLD_OVER = 4;
const KEEP_SHOWN = 3;

/// Consecutive calls. Cards are keyed by item id and never rebuilt.
export class ToolGroup {
  readonly element = h("div", "chat-tools");
  private fold = button("", "chat-tools__fold");
  private cards = new Map<string, ToolCard>();
  private unfolded = false;
  private rows: readonly ToolRow[] = [];

  constructor(private ctx: CardContext) {
    this.fold.hidden = true;
    this.fold.addEventListener("click", () => {
      this.unfolded = !this.unfolded;
      this.applyFold();
      this.ctx.resized();
    });
    this.element.appendChild(this.fold);
  }

  has(id: string): boolean {
    return this.cards.has(id);
  }

  update(rows: readonly ToolRow[]): void {
    this.rows = rows;
    const keep = new Set(rows.map((r) => r.item.id));
    for (const [id, card] of this.cards) {
      if (!keep.has(id)) {
        card.element.remove();
        this.cards.delete(id);
      }
    }
    let at: ChildNode | null = this.fold.nextSibling;
    for (const row of rows) {
      let card = this.cards.get(row.item.id);
      if (card) card.update(row);
      else {
        card = new ToolCard(row, this.ctx);
        this.cards.set(row.item.id, card);
      }
      if (card.element === at) at = at.nextSibling;
      else this.element.insertBefore(card.element, at);
    }
    this.applyFold();
  }

  /// Show a folded card (search found it).
  reveal(el: Element): void {
    if (!(el as HTMLElement).hidden) return;
    this.unfolded = true;
    this.applyFold();
  }

  searchable(): { element: HTMLElement; text: string }[] {
    return [...this.cards.values()].map((c) => ({ element: c.element, text: c.haystack() }));
  }

  private applyFold(): void {
    const folds = this.rows.length > FOLD_OVER;
    let folded = 0;
    this.rows.forEach((row, i) => {
      // A failure is never folded away, nor a plan.
      const hide = folds && i < this.rows.length - KEEP_SHOWN && row.state !== "failed" && !row.tool.plan;
      if (hide) folded++;
      const card = this.cards.get(row.item.id);
      if (card) card.element.hidden = hide && !this.unfolded;
    });
    this.fold.hidden = folded === 0;
    this.fold.textContent = this.unfolded ? tr("chat.hideSteps") : tr("chat.earlierSteps", { n: folded });
    this.fold.setAttribute("aria-expanded", String(this.unfolded));
  }
}
