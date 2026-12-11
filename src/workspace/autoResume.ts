/// Whether a workspace's panes resume their agent sessions when it is first
/// opened. Absent (a config written before the switch) means yes.
export function shouldResume(ws: { auto_resume?: boolean } | undefined): boolean {
  return ws?.auto_resume !== false;
}
