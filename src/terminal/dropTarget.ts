/// The panel a file dropped on `hit` belongs to. Usually the pane under the
/// pointer, but a panel's title bar, and the card it becomes when zoomed out,
/// are outside its pane: those go by the frame, whose panel id is the pane id.
export function dropTargetId(hit: Element | null): string | null {
  const pane = hit?.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId;
  return pane || hit?.closest<HTMLElement>("[data-panel-id]")?.dataset.panelId || null;
}
