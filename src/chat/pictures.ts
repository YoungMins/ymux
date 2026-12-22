// Pictures of the conversation: fetched through the host when they come into
// view, held as blob URLs until their row goes, enlarged on click.

import type { ChatHost, ChatImage } from "./host";
import { h, iconButton, icon, tr } from "./dom";

export class Pictures {
  private urls = new Map<string, string>();
  private waiting = new Map<Element, () => void>();
  private observer: IntersectionObserver | null = null;
  private overlay: HTMLElement | null = null;
  private generation = 0;

  constructor(
    private host: ChatHost,
    private root: HTMLElement,
    private sub?: string,
  ) {
    if (typeof IntersectionObserver !== "undefined") {
      this.observer = new IntersectionObserver((entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const load = this.waiting.get(e.target);
          this.forget(e.target);
          load?.();
        }
      });
    }
  }

  strip(conv: string, images: readonly ChatImage[]): HTMLElement {
    const box = h("div", "chat-pictures");
    for (const img of images) box.appendChild(this.tile(conv, img));
    return box;
  }

  private tile(conv: string, img: ChatImage): HTMLElement {
    const b = h("button", "chat-picture");
    b.type = "button";
    b.setAttribute("aria-label", tr("chat.picture"));
    b.dataset.picture = img.id;
    b.appendChild(icon("image"));
    const load = (): void => void this.load(conv, img.id, b);
    const known = this.urls.get(`${conv}/${img.id}`);
    if (known) this.show(b, known);
    else if (this.observer) {
      this.waiting.set(b, load);
      this.observer.observe(b);
    } else load();
    b.addEventListener("click", () => {
      const url = this.urls.get(`${conv}/${img.id}`);
      if (url) this.enlarge(url, b);
    });
    return b;
  }

  private async load(conv: string, id: string, tile: HTMLElement): Promise<void> {
    const generation = this.generation;
    let reply;
    try {
      reply = await this.host.picture(conv, id, this.sub);
    } catch {
      return;
    }
    if (generation !== this.generation) return;
    if (reply.result !== "ok") {
      tile.title = tr("chat.gone");
      tile.classList.add("chat-picture--gone");
      return;
    }
    const key = `${conv}/${id}`;
    let url = this.urls.get(key);
    if (!url) {
      const bytes = Uint8Array.from(atob(reply.data), (c) => c.charCodeAt(0));
      url = URL.createObjectURL(new Blob([bytes], { type: `image/${reply.type}` }));
      this.urls.set(key, url);
    }
    this.show(tile, url);
  }

  private show(tile: HTMLElement, url: string): void {
    const img = h("img", "chat-picture__img");
    img.alt = tr("chat.picture");
    img.src = url;
    tile.replaceChildren(img);
  }

  private enlarge(url: string, from: HTMLElement): void {
    this.closeOverlay();
    const o = h("div", "chat-lightbox");
    o.setAttribute("role", "dialog");
    o.setAttribute("aria-label", tr("chat.picture"));
    const img = h("img");
    img.alt = tr("chat.picture");
    img.src = url;
    const close = iconButton("close", tr("chat.close"));
    const done = (): void => {
      this.closeOverlay();
      from.focus();
    };
    o.addEventListener("click", done);
    o.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        done();
      }
    });
    o.append(img, close);
    this.root.appendChild(o);
    this.overlay = o;
    close.focus();
  }

  private closeOverlay(): void {
    this.overlay?.remove();
    this.overlay = null;
  }

  private forget(el: Element): void {
    this.waiting.delete(el);
    this.observer?.unobserve(el);
  }

  /// Revoke pictures whose item is no longer loaded.
  keep(conv: string, ids: ReadonlySet<string>): void {
    for (const [key, url] of this.urls) {
      if (key.startsWith(`${conv}/`) && ids.has(key.slice(conv.length + 1))) continue;
      URL.revokeObjectURL(url);
      this.urls.delete(key);
    }
    for (const el of this.waiting.keys()) if (!el.isConnected) this.forget(el);
  }

  clear(): void {
    this.generation++;
    this.closeOverlay();
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
    this.observer?.disconnect();
    this.waiting.clear();
  }
}
