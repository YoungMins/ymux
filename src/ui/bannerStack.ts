// The one stack the app's banners (update, feedback) are mounted in. It lives
// inside the central area (between the workspace panel and the side panel),
// as the FIRST child of `.workspace-stage` (above the workspace host, in
// flow), so nothing the canvas re-renders or hides can remove it, banners show
// at the top, and it is clear of the minimap, the canvas toolbar and the
// bottom hint bar. A change of its height is reported to the canvases
// (WorkspaceManager.setBannerHeight), which keep their panels in place.

export function mountBannerStack(stage: HTMLElement): HTMLElement {
  const stack = document.createElement("div");
  stack.className = "banner-stack";
  stage.prepend(stack);
  return stack;
}
