/// Whether a workspace's panes resume their agent sessions when it is first
/// opened. Absent (a config written before the switch) means yes.
/// What a restored pane does at spawn. A hidden hydrate (the manager built the
/// workspace for a panel it opens, the owner never asked to see it) must not
/// resume agents or type the saved startup commands: those are the owner's to
/// start by opening the workspace.
export function launchPlan(o: { autoResume: boolean; hiddenHydrate: boolean }): {
  lookup: boolean;
  runStartup: boolean;
} {
  return { lookup: o.autoResume && !o.hiddenHydrate, runStartup: !o.hiddenHydrate };
}

export function shouldResume(ws: { auto_resume?: boolean } | undefined): boolean {
  return ws?.auto_resume !== false;
}
