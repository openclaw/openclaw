import type { GatewaySessionRow } from "../api/types.ts";
import { registerChatGoalsOptionalEnglish } from "../i18n/locales/en-chat-goals-optional.ts";
import { registerChatProviderReviewEnglish } from "../i18n/locales/en-chat-provider-review.ts";
import type { ChatProps } from "../pages/chat/chat-view.tsx";
import type { ChatComposerProps } from "../pages/chat/components/chat-composer-types.ts";
import { approvalStreamMatchesSession } from "../pages/chat/session-approval-projection.ts";
import { registerEnglishCatalog, t } from "./reactive/i18n.ts";

registerEnglishCatalog(registerChatGoalsOptionalEnglish);
registerEnglishCatalog(registerChatProviderReviewEnglish);

export function formatGoalRunStateLabel(
  state: GatewaySessionRow["goalRunState"],
  props?: Partial<ChatComposerProps> & Pick<ChatProps, "inlineApproval">,
) {
  const row = props?.selectedSession;
  if (row?.goal?.status === "active") {
    if (row.providerReview) {
      return t(
        row.providerReview.canContinue
          ? "chat.providerReview.pausedTitle"
          : "chat.providerReview.stoppedTitle",
      );
    }
    if (
      props?.gatewayQuestionPrompts?.some(
        (question) =>
          question.status === "pending" && !props.gatewayQuestionSources?.has(question.id),
      )
    ) {
      return t("sessionsView.waitingForAnswer");
    }
    const source = props?.inlineApproval?.sourceSessionKey;
    const agentId = row.agentId ?? props?.currentAgentId;
    if (
      props?.waitingApproval ||
      (props?.inlineApproval && (!source || approvalStreamMatchesSession(source, row.key, agentId)))
    ) {
      return t("chat.waitingForApproval");
    }
    if (state === "waiting") {
      if (row.goalWaitingChildren) {
        return t(
          row.goalWaitingChildren === 1
            ? "chat.goals.waitingSubagent"
            : "chat.goals.waitingSubagents",
          { count: String(row.goalWaitingChildren) },
        );
      }
      if (row.yieldWaitReasons?.includes("background-command")) {
        return t("sessionsView.waitingForBackgroundProcess");
      }
      if (row.yieldWaitReasons?.includes("message")) {
        return t("chat.waitingForMessage");
      }
    }
  }
  return t(`chat.goals.${state ?? "active"}`);
}
