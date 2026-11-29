import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { canDecideApproval } from "../app/exec-approval.ts";
import { InboxArrivals } from "../app/inbox-arrivals.ts";
import { acquireQuestionAttention } from "../app/question-attention.ts";
import type { SidebarAttentionStoreSources } from "../app/sidebar-attention-store.ts";
import type { SidebarAttentionDismissal } from "./sidebar-attention-dismissals.ts";
import { SidebarReviewRequests } from "./sidebar-review-requests.ts";

/** Project current Requests and announce only producer-confirmed arrivals; no second decision queue. */
export function bindInboxRequests(
  sources: SidebarAttentionStoreSources,
  changed: () => void,
  dismissed: (dismissal: SidebarAttentionDismissal) => boolean,
) {
  const questions = acquireQuestionAttention(sources.gateway);
  const reviewsCards = new InboxArrivals(),
    questionCards = new InboxArrivals(),
    approvalCards = new InboxArrivals();
  const reviews = new SidebarReviewRequests(
    sources.gateway,
    () => {
      reviewsCards.retain((id) => reviews.entries.some((row) => row.id === id));
      changed();
    },
    (review) => {
      if (!review.dismissal || !dismissed(review.dismissal)) {
        reviewsCards.show(review.id, (signal) =>
          sources.onArrival?.({ kind: "review", review }, signal),
        );
      }
    },
  );
  const stops = [
    questions.feed.subscribe(() => {
      questionCards.retain((id) => questions.feed.pending.some((row) => row.id === id));
      changed();
    }),
    questions.feed.subscribeArrivals((question) =>
      questionCards.show(question.id, (signal) =>
        sources.onArrival?.(
          { kind: "question", id: question.id, sessionKey: question.sessionKey },
          signal,
        ),
      ),
    ),
    sources.overlays.subscribe((overlay, approval) => {
      approvalCards.retain((id) => overlay.approvalQueue.some((row) => row.id === id));
      changed();
      if (approval && canDecideApproval(approval, overlay.approvalCanGrant)) {
        approvalCards.show(approval.id, (signal) =>
          sources.onArrival?.(
            {
              kind: "approval",
              id: approval.id,
              sessionKey: approval.sourceSessionKey ?? approval.request.sessionKey ?? undefined,
            },
            signal,
          ),
        );
      }
    }),
    sources.gateway.subscribeEvents((event) => {
      if (event.event === "device.pair.requested" || event.event === "device.pair.resolved") {
        const id = isRecord(event.payload) && event.payload.requestId;
        void reviews.refresh(
          "devices",
          event.event === "device.pair.requested" && typeof id === "string" ? id : undefined,
        );
      } else if (event.event === "sessions.changed" && isRecord(event.payload)) {
        const { reason, sessionKey } = event.payload;
        if (typeof sessionKey === "string" && typeof reason === "string") {
          const row = isRecord(event.payload.session) ? event.payload.session : undefined;
          const ownPlacement =
            reason === "placement" &&
            isRecord(row?.owner) &&
            isRecord(row.owner.actor) &&
            row.owner.actor.type === "human" &&
            row.owner.actor.id === sources.gateway.snapshot.selfUser?.id;
          if (
            reason === "owner" ||
            ownPlacement ||
            (reviews.entries.some(
              (review) => review.target.route === "chat" && review.target.key === sessionKey,
            ) &&
              ["delete", "archive", "sharing", "placement"].includes(reason))
          ) {
            void reviews.sessionChanged(
              sessionKey,
              typeof event.payload.agentId === "string" ? event.payload.agentId : undefined,
              reason,
            );
          }
        }
      }
    }),
  ];
  const reset = () => {
    reviews.reset();
    reviewsCards.clear();
    questionCards.clear();
    approvalCards.clear();
  };
  let opened = false;
  return {
    get questions() {
      return questions.feed.pending;
    },
    get reviews() {
      return reviews.entries;
    },
    get opened() {
      return opened;
    },
    reset,
    refresh(pairingOnly = false) {
      opened = true;
      if (!pairingOnly) {
        void reviews.refresh("sessions");
      }
      void reviews.refresh("devices");
      void reviews.refresh("channels");
    },
    dismiss(id: string) {
      reviewsCards.retain((key) => key !== id);
    },
    dispose() {
      stops.forEach((stop) => stop());
      questions.release();
      reset();
    },
  };
}
