// DOM half of agent links: arrows + badges in the canvas SVG overlay, a
// connector handle on each terminal panel, the link popover and the toolbar
// "stop all" button. The geometry is pure (linkGeometry.ts); this file is
// checked by hand in the app.
import { t } from "../i18n/i18n";
import { followPointer, swallowNextClick } from "../ui/pointerDrag";
import { showToast } from "../ui/Toast";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import type { AgentLink } from "../types";
import { DEFAULT_MAX_ROUNDS, INSTRUCTION_MAX, MAX_ROUNDS_LIMIT, UNLIMITED_ROUNDS, LINK_REFUSAL_KEY } from "./linkModel";
import type { LinkState } from "./linkRouter";
import { OPPOSITE, badgePoint, badgeText, badgeWidth, linkAnchors, linkPath, type Pt, type Side } from "./linkGeometry";
import type { WorkspaceCanvas } from "./WorkspaceCanvas";
import { openLinkTimeline } from "./LinkTimeline";

const SVG = "http://www.w3.org/2000/svg";

function svg<K extends keyof SVGElementTagNameMap>(tag: K, cls?: string, parent?: Element): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG, tag);
  if (cls) e.setAttribute("class", cls);
  parent?.appendChild(e);
  return e;
}

const STATE_KEY: Partial<Record<LinkState, string>> = {
  "in-flight": "links.state.inFlight",
  capped: "links.state.capped",
  "no-answer": "links.state.noAnswer",
  "waiting-session": "links.state.waitingSession",
  stopped: "links.state.stopped",
};

export function mountLinkLayer(canvas: WorkspaceCanvas, wsId: number, manager: WorkspaceManager): () => void {
  const markerId = `ymux-link-arrow-${wsId}`;
  const defs = svg("defs", undefined, canvas.overlay);
  const marker = svg("marker", undefined, defs);
  marker.setAttribute("id", markerId);
  marker.setAttribute("viewBox", "0 0 10 10");
  marker.setAttribute("refX", "9");
  marker.setAttribute("refY", "5");
  marker.setAttribute("markerWidth", "8");
  marker.setAttribute("markerHeight", "8");
  marker.setAttribute("orient", "auto-start-reverse");
  svg("path", "canvas-link__arrow", marker).setAttribute("d", "M 0 0 L 10 5 L 0 10 z");
  const group = svg("g", "canvas-links", canvas.overlay);

  const stopBtn = document.createElement("button");
  stopBtn.type = "button";
  stopBtn.className = "canvas-toolbar__stop-links";
  stopBtn.textContent = t("links.stopAll");
  stopBtn.addEventListener("click", () => manager.stopAllLinks());
  canvas.toolbar.appendChild(stopBtn);
  let closeTimeline: (() => void) | null = null;
  const logBtn = document.createElement("button");
  logBtn.type = "button";
  logBtn.className = "canvas-toolbar__link-log";
  logBtn.textContent = t("links.log.open");
  logBtn.addEventListener("click", () => {
    closeTimeline = openLinkTimeline(manager.linkLog, wsId, null);
  });
  canvas.toolbar.appendChild(logBtn);

  const handles = new Map<string, HTMLElement[]>();
  const SIDES: Side[] = ["right", "left", "top", "bottom"];
  let popover: { el: HTMLElement; close: () => void } | null = null;
  let disposed = false;
  let frame = 0;
  let cancelDrag: (() => void) | null = null;

  const local = (ev: PointerEvent): Pt => {
    const o = canvas.overlay.getBoundingClientRect();
    return { x: ev.clientX - o.left, y: ev.clientY - o.top };
  };

  // ── connector handles ────────────────────────────────────────────────────
  function startConnect(from: string, handle: HTMLElement, side: Side, down: PointerEvent): void {
    down.preventDefault();
    down.stopPropagation();
    const temp = svg("path", "canvas-link canvas-link--drag", canvas.overlay);
    temp.setAttribute("marker-end", `url(#${markerId})`);
    const hr = handle.getBoundingClientRect();
    const o = canvas.overlay.getBoundingClientRect();
    const a: Pt = { x: hr.left + hr.width / 2 - o.left, y: hr.top + hr.height / 2 - o.top };
    const draw = (b: Pt): void => temp.setAttribute("d", linkPath(a, b, side, OPPOSITE[side]));
    draw(local(down));
    let target: HTMLElement | null = null;
    const mark = (id: string | null): void => {
      const el = id === null ? null : canvas.panelFrame(id);
      if (el === target) return;
      target?.classList.remove("canvas-panel--link-target");
      target = el;
      target?.classList.add("canvas-panel--link-target");
    };
    cancelDrag = followPointer(
      (ev) => {
        draw(local(ev));
        mark(canvas.hitTestPanel(ev.clientX, ev.clientY));
      },
      (ev) => {
        temp.remove();
        mark(null);
        cancelDrag = null;
        if (!ev) return;
        swallowNextClick();
        const over = canvas.hitTestPanel(ev.clientX, ev.clientY);
        if (over === null) return;
        const refusal = manager.createLink(from, over);
        if (refusal) showToast(t(LINK_REFUSAL_KEY[refusal]));
      },
    );
  }

  let handlesAt = -1;
  // Panels that were not linkable at the last sync: a terminal pane can register after its panel was built.
  let notYet: string[] = [];
  /** Handles follow the panel set: only panels that were not linkable yet are queried while it is unchanged (`force` also after a link change). */
  function syncHandles(force = false): void {
    const version = canvas.structureVersion();
    if (!force && version === handlesAt && !notYet.some((id) => manager.isLinkable(id))) return;
    handlesAt = version;
    const all = canvas.panelIds();
    notYet = all.filter((id) => !manager.isLinkable(id));
    const ids = new Set(all.filter((id) => !notYet.includes(id)));
    for (const [id, hs] of handles) {
      if (!ids.has(id) || !canvas.panelFrame(id)?.contains(hs[0])) {
        for (const h of hs) h.remove();
        handles.delete(id);
      }
    }
    for (const id of ids) {
      if (handles.has(id)) continue;
      const frame = canvas.panelFrame(id);
      if (!frame) continue;
      const hs = SIDES.map((side) => {
        const h = document.createElement("div");
        h.className = `canvas-link-handle canvas-link-handle--${side}`;
        h.title = t("links.connect");
        h.setAttribute("aria-label", t("links.connect"));
        h.addEventListener("pointerdown", (ev) => startConnect(id, h, side, ev));
        frame.appendChild(h);
        return h;
      });
      handles.set(id, hs);
    }
  }

  // ── arrows ───────────────────────────────────────────────────────────────
  // One node set per link id, updated in place. Paths are in the canvas's world
  // layer, which the whole group is translated by (`applyOffset`), so a pan
  // moves the arrows without recomputing them.
  interface LinkNodes {
    g: SVGGElement;
    vis: SVGPathElement;
    hit: SVGPathElement;
    badge: SVGGElement;
    chip: SVGRectElement;
    text: SVGTextElement;
    title: SVGTitleElement | null;
    cls: string;
    d: string;
    at: string;
    label: string;
    tip: string;
  }
  const nodes = new Map<string, LinkNodes>();
  let offsetKey = "";

  function applyOffset(): void {
    const o = canvas.worldOffset();
    const key = `${o.x} ${o.y}`;
    if (key === offsetKey) return;
    offsetKey = key;
    group.setAttribute("transform", `translate(${o.x} ${o.y})`);
  }

  function dropNodes(id: string): void {
    nodes.get(id)?.g.remove();
    nodes.delete(id);
  }

  function makeNodes(id: string): LinkNodes {
    const g = svg("g", undefined, group);
    const vis = svg("path", "", g);
    vis.setAttribute("marker-end", `url(#${markerId})`);
    const hit = svg("path", "canvas-link__hit", g);
    const open = (ev: MouseEvent): void => {
      ev.preventDefault();
      ev.stopPropagation();
      openPopover(id, ev);
    };
    g.addEventListener("click", open);
    g.addEventListener("contextmenu", open);
    const badge = svg("g", "canvas-link__badge", g);
    const chip = svg("rect", undefined, badge);
    chip.setAttribute("height", "18");
    chip.setAttribute("y", "-9");
    chip.setAttribute("rx", "9");
    const text = svg("text", undefined, badge);
    const n: LinkNodes = { g, vis, hit, badge, chip, text, title: null, cls: "", d: "", at: "", label: "", tip: "" };
    nodes.set(id, n);
    return n;
  }

  function draw(): void {
    frame = 0;
    if (disposed) return;
    const links = manager.linksOf(wsId);
    stopBtn.disabled = links.length === 0;
    if (links.length === 0) {
      // Nothing to draw: no per-panel work at all while panning, moving or zooming.
      for (const id of [...nodes.keys()]) dropNodes(id);
      syncHandles();
      return;
    }
    syncHandles();
    // Arrows over a fullscreen terminal are noise.
    const display = canvas.fullscreenId() === null ? "" : "none";
    if (group.style.display !== display) group.style.display = display;
    applyOffset();
    const seen = new Set<string>();
    const directions = new Set(links.map((l) => `${l.from}:${l.to}`));
    for (const l of links) {
      const from = canvas.panelRect(l.from);
      const to = canvas.panelRect(l.to);
      if (!from || !to) continue;
      seen.add(l.id);
      const { a, b, sa, sb } = linkAnchors(from, to);
      if (directions.has(`${l.to}:${l.from}`)) {
        const sign = l.from < l.to ? 1 : -1;
        if (sa === "left" || sa === "right") {
          a.y += sign * 14;
          b.y += sign * 14;
        } else {
          a.x += sign * 34;
          b.x += sign * 34;
        }
      }
      const d = linkPath(a, b, sa, sb);
      const view = manager.linkView(l.id);
      const n = nodes.get(l.id) ?? makeNodes(l.id);
      const cls = `canvas-link canvas-link--${l.enabled ? view.state : "disabled"}`;
      if (n.cls !== cls) {
        n.cls = cls;
        n.vis.setAttribute("class", cls);
      }
      if (n.d !== d) {
        n.d = d;
        n.vis.setAttribute("d", d);
        n.hit.setAttribute("d", d);
      }
      const p = badgePoint(a, b, sa, sb);
      const at = `translate(${p.x} ${p.y})`;
      if (n.at !== at) {
        n.at = at;
        n.badge.setAttribute("transform", at);
      }
      const label = badgeText(view, l.max_rounds, !!l.instruction);
      if (n.label !== label) {
        n.label = label;
        n.text.textContent = label;
        const w = badgeWidth(label);
        n.chip.setAttribute("width", String(w));
        n.chip.setAttribute("x", String(-w / 2));
      }
      const key =
        view.reason === "took-over"
          ? "links.state.tookOver"
          : view.reason === "unknown-recipient"
            ? "links.state.unknownRecipient"
            : STATE_KEY[view.state];
      const tip = key ? t(key) : "";
      if (n.tip !== tip) {
        n.tip = tip;
        if (tip) {
          n.title ??= svg("title", undefined, n.badge);
          n.title.textContent = tip;
        } else {
          n.title?.remove();
          n.title = null;
        }
      }
    }
    for (const id of [...nodes.keys()]) if (!seen.has(id)) dropNodes(id);
  }

  function schedule(): void {
    if (!frame && !disposed) frame = requestAnimationFrame(draw);
  }

  // ── popover ──────────────────────────────────────────────────────────────
  function closePopover(): void {
    popover?.close();
    popover = null;
  }

  function openPopover(id: string, ev: MouseEvent): void {
    closePopover();
    const link: AgentLink | undefined = manager.linksOf(wsId).find((l) => l.id === id);
    if (!link) return;
    const el = document.createElement("div");
    el.className = "link-popover";
    const heading = document.createElement("strong");
    heading.textContent = `${manager.tabLabelFor(link.from)} → ${manager.tabLabelFor(link.to)}`;
    el.appendChild(heading);
    const row = (label: string, control: HTMLElement): void => {
      const r = document.createElement("label");
      r.className = "link-popover__row";
      const s = document.createElement("span");
      s.textContent = label;
      r.append(s, control);
      el.appendChild(r);
    };
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = link.enabled;
    enabled.addEventListener("change", () => manager.updateLink(id, { enabled: enabled.checked }));
    row(t("links.enabled"), enabled);
    const max = document.createElement("input");
    max.type = "number";
    max.min = "1";
    max.max = String(MAX_ROUNDS_LIMIT);
    const unlimited = document.createElement("input");
    unlimited.type = "checkbox";
    const shownRounds = (): number => manager.linksOf(wsId).find((l) => l.id === id)?.max_rounds ?? link.max_rounds;
    const syncRounds = (): void => {
      const n = shownRounds();
      unlimited.checked = n === UNLIMITED_ROUNDS;
      max.disabled = unlimited.checked;
      max.value = String(n === UNLIMITED_ROUNDS ? DEFAULT_MAX_ROUNDS : n);
    };
    syncRounds();
    max.addEventListener("change", () => {
      const n = Number.parseInt(max.value, 10);
      if (Number.isFinite(n) && n >= 1) manager.updateLink(id, { max_rounds: n });
      syncRounds();
    });
    unlimited.addEventListener("change", () => {
      manager.updateLink(id, { max_rounds: unlimited.checked ? UNLIMITED_ROUNDS : Math.max(1, Number.parseInt(max.value, 10) || DEFAULT_MAX_ROUNDS) });
      syncRounds();
    });
    row(t("links.maxRounds"), max);
    row(t("links.unlimited"), unlimited);
    const ta = document.createElement("textarea");
    ta.className = "link-popover__instruction";
    ta.maxLength = INSTRUCTION_MAX;
    ta.rows = 3;
    ta.placeholder = t("links.instructionHint");
    ta.value = link.instruction ?? "";
    const stored = (): string => manager.linksOf(wsId).find((l) => l.id === id)?.instruction ?? "";
    const save = (): void => {
      if (ta.value !== stored()) manager.updateLink(id, { instruction: ta.value });
    };
    ta.addEventListener("change", save);
    row(t("links.instruction"), ta);
    const hint = document.createElement("small");
    hint.className = "link-popover__hint";
    hint.textContent = t("links.autoHint");
    el.appendChild(hint);
    const button = (label: string, run: () => void): HTMLButtonElement => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", () => {
        save();
        run();
        closePopover();
      });
      el.appendChild(b);
      return b;
    };
    const reverse = (): AgentLink | undefined => manager.linksOf(wsId).find((l) => l.from === link.to && l.to === link.from);
    const both = document.createElement("input");
    both.type = "checkbox";
    both.addEventListener("change", () => {
      save();
      const back = reverse();
      if (both.checked) {
        manager.makeBidirectional(id);
        enabled.checked = true;
      } else if (back) manager.updateLink(back.id, { enabled: false });
      syncEnabled();
    });
    row(t("links.bidirectional"), both);
    const share = button(t("links.share"), () => manager.shareLinkProtocol(id));
    const start = button(t("links.startPair"), () => void manager.startPair(id));
    const syncEnabled = (): void => {
      both.checked = enabled.checked && !!reverse()?.enabled;
      share.disabled = start.disabled = !enabled.checked;
    };
    enabled.addEventListener("change", syncEnabled);
    syncEnabled();
    const lastChain = manager.linkLog.lastChainOfLink(wsId, id);
    button(t("links.conversation"), () => {
      closeTimeline = openLinkTimeline(manager.linkLog, wsId, lastChain);
    }).disabled = lastChain === null;
    button(t("links.reset"),() => manager.resetLinkRounds(id));
    button(t("links.delete"), () => manager.deleteLink(id));
    document.body.appendChild(el);
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    el.style.left = `${Math.max(4, Math.min(ev.clientX, window.innerWidth - w - 4))}px`;
    el.style.top = `${Math.max(4, Math.min(ev.clientY, window.innerHeight - h - 4))}px`;
    const onDown = (e: PointerEvent): void => {
      if (!el.contains(e.target as Node)) closePopover();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") closePopover();
    };
    // After this click finishes, so the opening click does not close it.
    const arm = setTimeout(() => window.addEventListener("pointerdown", onDown, true), 0);
    window.addEventListener("keydown", onKey, true);
    popover = {
      el,
      close: () => {
        save();
        clearTimeout(arm);
        window.removeEventListener("pointerdown", onDown, true);
        window.removeEventListener("keydown", onKey, true);
        el.remove();
      },
    };
  }

  let lastZoom = canvas.view().zoom;
  const offs = [
    // A pan only moves the group; a zoom changes every panel's rect, so it redraws.
    canvas.onViewChange((v) => {
      applyOffset();
      if (v.zoom !== lastZoom) {
        lastZoom = v.zoom;
        schedule();
      }
    }),
    canvas.onGeometryChange(schedule),
    manager.onLinksChange(() => {
      syncHandles(true);
      schedule();
    }),
  ];
  schedule();

  return () => {
    disposed = true;
    if (frame) cancelAnimationFrame(frame);
    for (const off of offs) off();
    cancelDrag?.();
    closePopover();
    for (const hs of handles.values()) for (const h of hs) h.remove();
    handles.clear();
    nodes.clear();
    group.remove();
    defs.remove();
    stopBtn.remove();
    logBtn.remove();
    closeTimeline?.();
  };
}
