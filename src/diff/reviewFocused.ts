// "Review changes" for the focused panel's folder: shared by the command
// palette and the terminal's context menu.
import { t } from "../i18n/i18n";
import { api, errorKind, gitApi } from "../ipc/bridge";
import { openDiffReview } from "./DiffReview";

export async function reviewChangesAt(cwd: string | null): Promise<void> {
  const notify = (body: string) => void api.notify(t("diff.command"), body).catch(() => {});
  if (!cwd) return notify(t("diff.noCwd"));
  try {
    await openDiffReview(await gitApi.repoRoot(cwd));
  } catch (e) {
    notify(errorKind(e) === "not_a_repo" ? t("diff.notRepo") : t("diff.noCwd"));
  }
}
