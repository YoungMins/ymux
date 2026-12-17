/// A pane's own title row repeats the canvas frame bar when the two read the
/// same: only then may the row be hidden. Any difference (a dirty mark, a page
/// title, a folder that changed since) keeps it visible.
export function isDuplicateTitle(own: string | null | undefined, barTitle: string): boolean {
  return own != null && own !== "" && own === barTitle;
}
