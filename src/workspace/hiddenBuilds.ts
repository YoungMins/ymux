/// Workspaces being built hidden (for the manager), with the build in flight.
///
/// The entry exists BEFORE the build starts: a build runs synchronously up to
/// its first await, which already spawns the first pane, and that pane asks
/// `has` whether it is a restored pane of a hidden build.
export class HiddenBuilds {
  private map = new Map<number, Promise<void>>();

  has(id: number): boolean {
    return this.map.has(id);
  }

  /// The build in flight for `id`, to wait for.
  pending(id: number): Promise<void> | undefined {
    return this.map.get(id);
  }

  /// Runs `build` with `id` registered; the entry goes on success and failure.
  async begin(id: number, build: () => Promise<void>): Promise<void> {
    let done!: () => void;
    this.map.set(id, new Promise<void>((r) => (done = r)));
    try {
      await build();
    } finally {
      this.map.delete(id);
      done();
    }
  }
}
