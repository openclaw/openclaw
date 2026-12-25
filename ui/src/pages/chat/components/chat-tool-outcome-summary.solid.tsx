import { For, Show, createMemo } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatToolLabelsEnglish } from "../../../i18n/locales/en-chat-tool-labels.ts";
import type { ToolCard } from "../../../lib/chat/chat-types.ts";
import {
  readToolApprovalReviews,
  type resolveToolApprovalReviewOutcome,
} from "../../../lib/chat/tool-approval-reviews.ts";
import { isToolCardError, isToolCardSkipped } from "../../../lib/chat/tool-cards.ts";
import { t, registerEnglishCatalog } from "../../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerChatToolLabelsEnglish);

export function ToolOutcomeSummary(props: { card: ToolCard }) {
  const exitCode = () => props.card.exitCode;
  return (
    <>
      <Show when={isToolCardError(props.card)}>
        <span class="chat-tool-failure">
          {exitCode() === undefined || exitCode() === 0
            ? t("chat.toolCards.failed")
            : t("chat.toolCards.exitCode", { code: String(exitCode()) })}
        </span>
      </Show>
      <Show when={isToolCardSkipped(props.card)}>
        <span class="chat-tool-skipped">{t("chat.toolCards.skipped")}</span>
      </Show>
    </>
  );
}

type ReviewOutcome = ReturnType<typeof resolveToolApprovalReviewOutcome>;
export function ToolReviewOutcome(props: { outcome: ReviewOutcome; reviewer?: string }) {
  return (
    <Show when={props.outcome}>
      <span
        class="chat-activity-group__review-status"
        data-outcome={props.outcome}
        role="img"
        aria-label={t(`chat.toolCards.review.${props.outcome}`, {
          reviewer: props.reviewer ?? "Review",
        })}
      >
        <Icon
          name={
            props.outcome === "denied"
              ? "shieldX"
              : props.outcome === "reviewing"
                ? "shieldQuestion"
                : "shieldCheck"
          }
        />
      </span>
    </Show>
  );
}

export function ToolApprovalReviews(props: { card: ToolCard }) {
  const reviews = createMemo(() => readToolApprovalReviews(props.card.details));
  return (
    <Show when={reviews().length > 0}>
      <div class="chat-tool-reviews">
        <For each={reviews()}>
          {(review) => {
            const adverse = ["denied", "timed_out", "aborted"].includes(review.status);
            const key =
              review.status === "in_progress"
                ? "reviewing"
                : review.status === "timed_out"
                  ? "timedOut"
                  : review.status;
            return (
              <div class="chat-tool-review" data-review-status={review.status}>
                <div class="chat-tool-review__header">
                  <span class="chat-tool-review__icon">
                    <Icon name={adverse ? "shieldX" : "shieldCheck"} />
                  </span>
                  <span class="chat-tool-review__label">
                    {t(`chat.toolCards.review.${key}`, { reviewer: review.label })}
                  </span>
                  <For
                    each={[
                      { kind: "risk", level: review.riskLevel },
                      { kind: "authorization", level: review.userAuthorization },
                    ]}
                  >
                    {(chip) => (
                      <Show when={chip.level}>
                        <span class="chat-tool-review__chip">
                          {t(`chat.toolCards.review.${chip.kind}`, { level: chip.level! })}
                        </span>
                      </Show>
                    )}
                  </For>
                </div>
                <Show when={review.status !== "in_progress"}>
                  <div class="chat-tool-review__rationale">
                    {review.rationale ?? t("chat.toolCards.review.noRationale")}
                  </div>
                </Show>
              </div>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
