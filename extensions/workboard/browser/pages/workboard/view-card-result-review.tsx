/** @jsxImportSource @solidjs/web */
import type { WorkboardResultReviewRequest } from "@openclaw/workboard-contract";
import { For, Loading, Show, createMemo } from "solid-js";
import { t } from "../../i18n/index.ts";
import { workboardCardBoardId } from "../../lib/workboard/board-filter.ts";
import { replaceCard } from "../../lib/workboard/card-state.ts";
import { runWorkboardCardMutation } from "../../lib/workboard/mutations.ts";
import { normalizeCardPayload } from "../../lib/workboard/normalization.ts";
import type { WorkboardCard, WorkboardUiState } from "../../lib/workboard/types.ts";
import { workboardMutationContext, type WorkboardProps } from "./view-helpers.tsx";

function reviewScope(owner: WorkboardProps, card: WorkboardCard) {
  return {
    cardId: card.id,
    boardId: workboardCardBoardId(card),
    tenant: card.metadata?.automation?.tenant ?? "",
    client: owner.connected ? owner.client : null,
    sessionKey: card.execution?.sessionKey ?? card.sessionKey,
    runId: card.execution?.runId ?? card.runId,
    updatedAt: card.updatedAt,
    status: card.status,
  };
}

type ReviewScope = ReturnType<typeof reviewScope>;

function sameExecution(a: ReviewScope, b: ReviewScope) {
  return (
    a.client === b.client &&
    a.cardId === b.cardId &&
    a.boardId === b.boardId &&
    a.tenant === b.tenant &&
    a.sessionKey === b.sessionKey &&
    a.runId === b.runId
  );
}

function sameRevision(a: ReviewScope, b: ReviewScope) {
  return sameExecution(a, b) && a.updatedAt === b.updatedAt && a.status === b.status;
}

function reviewReconciler(owner: WorkboardProps, target: ReviewScope) {
  const isCurrent = (state: WorkboardUiState) => {
    const current = state.cards.find((card) => card.id === target.cardId);
    return current !== undefined && sameRevision(target, reviewScope(owner, current));
  };
  const applyCard: typeof replaceCard = (state, receipt) => {
    if (
      receipt.updatedAt >= target.updatedAt &&
      isCurrent(state) &&
      sameExecution(target, reviewScope(owner, receipt))
    ) {
      replaceCard(state, receipt);
    }
  };
  return {
    applyCard,
    isFailureCurrent: (state: WorkboardUiState) =>
      state.detailCardId === target.cardId && isCurrent(state),
  };
}

export function CardResultReview(props: {
  owner: WorkboardProps;
  card: WorkboardCard;
  writable: boolean;
  busy: boolean;
}) {
  const scope = createMemo(() => reviewScope(props.owner, props.card), { equals: sameRevision });
  const listing = createMemo(async () => {
    const target = scope();
    const { client, cardId, boardId, tenant, sessionKey, runId, status } = target;
    if (!client || (status !== "review" && status !== "done")) {
      return undefined;
    }
    const response = await client
      .request<{ requests: WorkboardResultReviewRequest[] }>("workboard.resultReviews.list", {
        cardId,
        boardId,
        tenant,
      })
      .catch(() => undefined);
    if (!Array.isArray(response?.requests)) {
      return { target, review: status === "review" ? null : undefined };
    }
    const exact = response.requests.filter(
      (item) =>
        item?.cardId === cardId &&
        item.boardId === boardId &&
        item.tenant === tenant &&
        item.sessionKey === sessionKey &&
        item.runId === runId,
    );
    return { target, review: exact.find((item) => item.status === "pending") ?? exact.at(-1) };
  });
  const request = () => {
    const result = listing();
    return result?.target === scope() ? result.review : undefined;
  };

  async function resolve(decision: "reviewed" | "withdrawn") {
    const review = request();
    const target = scope();
    if (
      review?.status !== "pending" ||
      target.status !== "review" ||
      !props.writable ||
      props.busy ||
      !sameRevision(target, reviewScope(props.owner, props.card))
    ) {
      return;
    }
    const { applyCard, isFailureCurrent } = reviewReconciler(props.owner, target);
    await runWorkboardCardMutation(
      {
        ...workboardMutationContext(props.owner),
        cardId: target.cardId,
        reconcileConflict: applyCard,
        isFailureCurrent,
      },
      async (state, client) => {
        const payload = await client.request<{ card: unknown }>("workboard.resultReviews.resolve", {
          cardId: target.cardId,
          boardId: target.boardId,
          tenant: target.tenant,
          requestId: review.id,
          expectedUpdatedAt: target.updatedAt,
          expectedRevision: review.revision,
          decision,
        });
        applyCard(state, normalizeCardPayload(payload));
      },
    );
  }

  return (
    <Loading on={scope()}>
      <Show when={request() === null}>
        <p role="status">{t("workboard.resultReviewUnavailable")}</p>
      </Show>
      <Show when={request()}>
        {(review) => (
          <section
            class="workboard-detail__execution"
            aria-label={t("workboard.resultReviewTitle")}
          >
            <h3>{t("workboard.resultReviewTitle")}</h3>
            <p>{review().result.summary}</p>
            <For each={review().result.proof} keyed={(proof) => proof.id}>
              {(proof) => (
                <p>{[proof().label, proof().status, proof().note].filter(Boolean).join(" · ")}</p>
              )}
            </For>
            <For each={review().result.artifacts} keyed={(artifact) => artifact.id}>
              {(artifact) => <p>{artifact().label ?? artifact().path ?? artifact().url}</p>}
            </For>
            <Show
              when={
                review().status === "pending" && props.writable && props.card.status === "review"
              }
            >
              <div class="workboard-detail__actions">
                <button
                  type="button"
                  class="btn primary"
                  disabled={props.busy}
                  onClick={() => void resolve("reviewed")}
                >
                  {t("workboard.resultReviewMark")}
                </button>
                <button
                  type="button"
                  class="btn"
                  disabled={props.busy}
                  onClick={() => void resolve("withdrawn")}
                >
                  {t("workboard.resultReviewWithdraw")}
                </button>
              </div>
            </Show>
            <Show when={review().status !== "pending"}>
              <p role="status">
                {t(
                  review().status === "reviewed"
                    ? "workboard.resultReviewReviewed"
                    : "workboard.resultReviewWithdrawn",
                )}
              </p>
            </Show>
          </section>
        )}
      </Show>
    </Loading>
  );
}
