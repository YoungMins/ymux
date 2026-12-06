/// Pure list-reordering helpers behind the workspace panel's drag-to-reorder.
///
/// The panel renders `config.workspaces` in array order, so "reorder" is just
/// a splice of that Vec — it round-trips through TOML's `[[workspaces]]` array
/// for free, with no new model field and no CONFIG_VERSION bump.

/// Index the dragged row should be inserted *before*, given each row's
/// vertical midpoint (ascending, same coordinate space as `y`). Returns
/// `midpoints.length` when the pointer is past the last row.
export function insertIndexFromMidpoints(
  midpoints: readonly number[],
  y: number,
): number {
  let i = 0;
  while (i < midpoints.length && y > midpoints[i]) i += 1;
  return i;
}
