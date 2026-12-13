/** @jsxImportSource @solidjs/web */
import type { WorkboardReviewRequest } from "@openclaw/workboard-contract";
import { For, Show, createMemo } from "solid-js";
import { isSafeWorkboardReviewRequestLink } from "../../../src/review-request-link.ts";
import { t } from "../../i18n/index.ts";
import type { WorkboardCard } from "../../lib/workboard/index.ts";

function statusLabel(status: WorkboardReviewRequest["status"]): string {
  return status === "done"
    ? t("workboard.reviewRequestStatusDone")
    : t("workboard.reviewRequestStatusOpen");
}

/**
 * The documents a human must still review, each with its own deep link into the owning
 * surface (the docreview OpenReview editor). The section renders only when the card holds
 * entries. A row links only when the stored value passes the shared safe-link rule; an
 * unsafe stored link stays as data and shows no action, so a foreign payload cannot turn
 * into a navigation. `done` rows stay readable but visually damped.
 */
export function CardReviewRequests(props: { card: WorkboardCard }) {
  const requests = createMemo(() => props.card.metadata?.reviewRequests ?? []);
  return (
    <Show when={requests().length}>
      <section class="workboard-detail__section workboard-review-requests">
        <h3>{t("workboard.reviewRequestsTitle")}</h3>
        <ul class="workboard-review-requests__list">
          <For each={requests()} keyed={(request) => request.id}>
            {(request) => (
              <li
                class={[
                  "workboard-review-requests__row",
                  { "workboard-review-requests__row--done": request().status === "done" },
                ]}
              >
                <div class="workboard-review-requests__heading">
                  <strong>{request().label}</strong>
                  <span class="workboard-review-requests__status">
                    {statusLabel(request().status)}
                  </span>
                </div>
                <Show when={request().reason}>
                  {(reason) => (
                    <p class="workboard-review-requests__reason">
                      <span class="workboard-review-requests__reason-label">
                        {t("workboard.reviewRequestReason")}
                      </span>{" "}
                      {reason()}
                    </p>
                  )}
                </Show>
                <div class="workboard-review-requests__actions">
                  <Show
                    when={
                      isSafeWorkboardReviewRequestLink(request().link) ? request().link : undefined
                    }
                  >
                    {(href) => (
                      <a
                        class="btn workboard-review-requests__action"
                        href={href()}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {t("workboard.reviewRequestOpen")}
                      </a>
                    )}
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  );
}
