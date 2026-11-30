import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { lazy } from "solid-js";
import { hasVisiblePreparedActivity } from "../../../lib/chat/prepared-activity.ts";
import { extractToolCardsCached } from "../../../lib/chat/tool-cards.ts";
import { isContextCompactionMessage } from "../chat-progress.ts";

export const ActivityGroupContent = lazy(() => import("./chat-message-activity-view.tsx"), {
  export: "ActivityGroupContent",
});
export const ActivityOperation = lazy(() => import("./chat-message-activity-operation.tsx"), {
  export: "ActivityOperation",
});
const loadToolCards = () => import("./chat-tool-cards.solid.tsx");
export const ChatToolCard = lazy(loadToolCards, { export: "ChatToolCard" });
export const ToolApprovalReviews = lazy(loadToolCards, { export: "ToolApprovalReviews" });

export function prewarmSnapshotToolPresentation(messages: readonly unknown[]) {
  if (
    !messages.some(
      (message) =>
        extractToolCardsCached(message).length > 0 ||
        hasVisiblePreparedActivity(message) ||
        isContextCompactionMessage(message) ||
        asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.kind === "compaction",
    )
  ) {
    return;
  }
  return Promise.all([
    ActivityGroupContent.preload(),
    ActivityOperation.preload(),
    ChatToolCard.preload(),
    ToolApprovalReviews.preload(),
  ]);
}
