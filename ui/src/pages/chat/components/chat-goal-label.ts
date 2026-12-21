import type { SessionGoal } from "../../../api/types.ts";
import { registerChatGoalsEnglish } from "../../../i18n/locales/en-chat-goals.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerChatGoalsEnglish);

export function goalContinuationLabel(goal: SessionGoal) {
  const continuation = goal.status === "active" ? goal.continuation : undefined;
  switch (continuation?.state) {
    case "continuing":
      return t("chat.goals.continuing");
    case "waiting":
      return continuation.childRuns === 1
        ? t("chat.goals.waitingOne")
        : t("chat.goals.waitingMany", { count: String(continuation.childRuns) });
    case "idle":
      return t("chat.goals.idle");
    case "active":
      return t("chat.goals.active");
    default:
      return undefined;
  }
}
