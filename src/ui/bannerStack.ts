// The one stack the app's banners (update, feedback) are mounted in. It lives
// inside the central area (between the workspace panel and the side panel),
// as a sibling of the workspace host, so nothing the canvas re-renders or
// hides can remove it, and it sits top-centre, clear of the minimap, the
// canvas toolbar and the bottom hint bar.

export function mountBannerStack(stage: HTMLElement): HTMLElement {
  const stack = document.createElement("div");
  stack.className = "banner-stack";
  stage.appendChild(stack);
  return stack;
}
