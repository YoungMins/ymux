// Settings -> "Activity & notifications": the activity log, the turn-summary
// provider and the webhook destination list. Pure decisions live in
// `activityModel.ts`; each block is its own file (ActivityLogBlock,
// SummarizerBlock, WebhookBlock) over the shared builders in `activityDom.ts`.
//
// Every dynamic string goes in through textContent / value, never innerHTML.

import { t } from "../i18n/i18n";
import { webhookApi } from "../ipc/bridge";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import { el } from "./activityDom";
import { buildActivity } from "./ActivityLogBlock";
import { buildSummarizer } from "./SummarizerBlock";
import { buildDestinations } from "./WebhookBlock";
import { paintStatus } from "./webhookView";

const STATUS_POLL_MS = 5000;

export interface ActivitySectionOpts {
  /// Jump to Settings -> Security & automation (where the agent tracking toggle lives).
  goToSecurity: () => void;
}

/// Renders into `host`; the returned function stops the status polling.
export function renderActivitySection(
  host: HTMLElement,
  manager: WorkspaceManager,
  opts: ActivitySectionOpts,
): () => void {
  let disposed = false;
  const isDisposed = (): boolean => disposed;
  const statusEls = new Map<string, HTMLElement>();

  const poll = async (): Promise<void> => {
    if (disposed || statusEls.size === 0) return;
    try {
      const all = await webhookApi.status();
      if (disposed) return;
      for (const [id, box] of statusEls) paintStatus(box, all[id]);
    } catch {
      /* status is informational */
    }
  };

  host.appendChild(el("h3", "", t("settings.activity.heading")));
  host.appendChild(buildActivity(manager, opts.goToSecurity, isDisposed));
  host.appendChild(buildSummarizer(manager));
  host.appendChild(buildDestinations(manager, statusEls, poll, isDisposed));

  const timer = window.setInterval(() => void poll(), STATUS_POLL_MS);
  void poll();

  return () => {
    disposed = true;
    window.clearInterval(timer);
  };
}

