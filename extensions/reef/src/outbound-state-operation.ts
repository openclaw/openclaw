import type {
  PluginStateOperationCommand,
  PluginStateOperationTransaction,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import type { Envelope, MessageBody } from "../protocol/envelope.js";
import type { Verdict } from "../protocol/guard.js";
import { formatHandleEpoch } from "../protocol/identity.js";
import {
  computeApprovalDigest,
  PipelineError,
  prepareOutboundProposal,
} from "../protocol/pipeline.js";
import {
  appendReefAuditEvents,
  type ReefAuditAppendEvent,
  type ReefAuditOperationConfig,
} from "./audit-state-operation.js";
import {
  matchesReefPeerIdentity,
  reefPeerIdentity,
  type ReefPeerIdentity,
} from "./friend-types.js";
import { parseReefReviewRecord, type ReefReviewRecord } from "./state-format.js";
import {
  lookupReefReviewDecision,
  requestReefReview,
  ReefReviewCapacityError,
} from "./state-operation.js";
import {
  ReefOutboundDeliverySchema,
  ReefPeerStateSchema,
  type ReefPeerStateSnapshot,
} from "./trust-store-format.js";

export type ReefOutboundFailure =
  | { kind: "unapproved" | "review-expired" | "peer-changed" | "duplicate" }
  | { kind: "review-capacity" }
  | { kind: "composition-failed" }
  | {
      kind: "pipeline";
      stage: PipelineError["stage"];
      message: string;
      verdict?: Verdict;
      reviewOutcome?: "pending" | "denied";
      approvalDigest?: string;
    };

type OutboundBinding = {
  id: string;
  from: string;
  to: string;
  direction: "outbound";
  bodyHash: string;
  approvalDigest: string;
};
type ReefPreparedOutbound = {
  proposalEntry: string;
  binding: OutboundBinding;
  recipient: ReefPeerIdentity;
  afterApproval: boolean;
  peerRevision: number;
};
type OperationInput = {
  peer: string;
  peerKey: string;
  audit: ReefAuditOperationConfig;
};
export type ReefOutboundOperations = {
  prepare: {
    input: OperationInput & {
      id: string;
      resumeReview: boolean;
      from: string;
      body: MessageBody;
      senderSigningKeyLength: number;
      policyVersion: string;
      expectedRecipient?: ReefPeerIdentity;
    };
    output: { kind: "prepared"; prepared: ReefPreparedOutbound } | ReefOutboundFailure;
  };
  finish: {
    input: OperationInput & {
      prepared: ReefPreparedOutbound;
      verdict: Verdict;
      envelope?: Envelope;
      textHash: string;
      resendDisabled?: true;
      reviewMaxEntries: number;
    };
    output: { kind: "recorded" } | ReefOutboundFailure;
  };
};

function matchesReviewedRecipient(
  record: ReefReviewRecord,
  peerKey: string,
  peerRevision: number,
): boolean {
  return record.recipient?.key === peerKey && record.recipient.revision === peerRevision;
}

function reviewFailure(
  approvalDigest: string,
  denied: boolean,
  verdict?: Verdict,
): ReefOutboundFailure {
  return {
    kind: "pipeline",
    stage: "review",
    message: denied ? "review explicitly denied" : "review approval pending",
    reviewOutcome: denied ? "denied" : "pending",
    approvalDigest,
    verdict,
  };
}

export function runReefOutboundOperation(
  command: PluginStateOperationCommand<ReefOutboundOperations>,
  tx: PluginStateOperationTransaction,
): ReefOutboundOperations[keyof ReefOutboundOperations]["output"] {
  const scope = command.input;
  const now = Date.now();
  const events: ReefAuditAppendEvent[] = [];
  const event = (type: string, payload: unknown) =>
    events.push({ type, payload, ts: Math.floor(now / 1000) });
  const finish = <T>(result: T): T => {
    appendReefAuditEvents(tx, scope.audit, events);
    return result;
  };
  if (command.type === "prepare") {
    const input = command.input;
    const [peerValue, delivery] = tx.lookupMany([
      { store: 0, key: input.peerKey },
      { store: 1, key: `${input.peerKey}:${input.id}` },
    ]);
    const peerState: ReefPeerStateSnapshot =
      peerValue === undefined ? { revision: 0 } : ReefPeerStateSchema.parse(peerValue);
    const friend = peerState.trust;
    if (
      !friend ||
      friend.safetyNumberChanged ||
      (input.expectedRecipient && !matchesReefPeerIdentity(friend, input.expectedRecipient))
    ) {
      return { kind: "unapproved" };
    }
    if (delivery !== undefined) {
      return { kind: "duplicate" };
    }
    const to = formatHandleEpoch(input.peer, friend.keyEpoch);
    let proposal;
    try {
      proposal = prepareOutboundProposal(
        { ...input, to, recipientEncryptionPublicKey: friend.x25519PublicKey },
        input.senderSigningKeyLength,
      );
    } catch (error) {
      if (!(error instanceof PipelineError)) {
        throw error;
      }
      return { kind: "pipeline", stage: error.stage, message: error.message };
    }
    const { checks, proposalHash } = proposal;
    const approved =
      input.resumeReview && checks.allowed
        ? tx.entries<ReefReviewRecord>(5).find(({ key, value }) => {
            const { review } = value;
            return (
              value.approved === true &&
              review.direction === "outbound" &&
              review.from === input.from &&
              review.to === to &&
              review.bodyHash === proposalHash &&
              review.approvalDigest === key &&
              key ===
                computeApprovalDigest(
                  review.id,
                  input.from,
                  to,
                  "outbound",
                  proposalHash,
                  input.policyVersion,
                ) &&
              tx.lookup(1, `${input.peerKey}:${review.id}`) === undefined &&
              matchesReviewedRecipient(
                parseReefReviewRecord(value)!,
                input.peerKey,
                peerState.revision,
              )
            );
          })
        : undefined;
    const id = approved?.value.review.id ?? input.id;
    const approvalDigest = approved?.key ?? proposal.approvalDigest;
    const binding: OutboundBinding = {
      id,
      from: input.from,
      to,
      direction: "outbound",
      bodyHash: proposalHash,
      approvalDigest,
    };
    event("proposal", {
      id,
      from: input.from,
      to,
      bodyHash: proposalHash,
      approvalDigest,
      body: input.body,
    });
    if (!checks.allowed) {
      event("deterministic_verdict", {
        id,
        approvalDigest,
        decision: "deny",
        findings: checks.findings,
      });
      return finish({
        kind: "pipeline" as const,
        stage: "deterministic" as const,
        message: "deterministic checks denied message",
      });
    }
    const review = parseReefReviewRecord(tx.lookup(5, approvalDigest));
    if (review && !review.approved) {
      return finish(reviewFailure(approvalDigest, review.approved === false));
    }
    if (review) {
      if (!approved && !matchesReviewedRecipient(review, input.peerKey, peerState.revision)) {
        return finish({ kind: "review-expired" as const });
      }
      event("review_approval", { ...binding, approved: true });
    }
    const [proposalEntry] = appendReefAuditEvents(tx, scope.audit, events);
    return {
      kind: "prepared" as const,
      prepared: {
        proposalEntry: proposalEntry!.entryHash,
        binding,
        recipient: reefPeerIdentity(friend),
        afterApproval: review !== undefined,
        peerRevision: peerState.revision,
      },
    };
  }

  const { prepared, verdict } = command.input;
  const { binding, recipient, afterApproval } = prepared;
  event("guard_verdict", {
    ...binding,
    ...(afterApproval ? { afterApproval: true } : {}),
    ...verdict,
  });
  if (verdict.decision === "deny") {
    return finish({
      kind: "pipeline" as const,
      stage: "guard" as const,
      message: afterApproval
        ? "guard denied approved message"
        : "Reef outbound guard denied the message. Do not retry or rephrase it automatically; ask the owner before sending related content.",
      verdict,
    });
  }
  const review = lookupReefReviewDecision(tx, 5, binding.approvalDigest);
  if (
    (afterApproval && (review === "none" || review === "pending" || !review.approved)) ||
    (!afterApproval && review !== "none")
  ) {
    return finish(
      reviewFailure(
        binding.approvalDigest,
        review !== "none" && review !== "pending" && !review.approved,
        verdict,
      ),
    );
  }
  const deliveryKey = `${scope.peerKey}:${binding.id}`;
  const [peerValue, delivery] = tx.lookupMany([
    { store: 0, key: scope.peerKey },
    { store: 1, key: deliveryKey },
  ]);
  const peerState: ReefPeerStateSnapshot =
    peerValue === undefined ? { revision: 0 } : ReefPeerStateSchema.parse(peerValue);
  if (
    peerState.revision !== prepared.peerRevision ||
    !matchesReefPeerIdentity(peerState.trust, recipient)
  ) {
    return finish({ kind: "peer-changed" as const });
  }
  if (delivery !== undefined) {
    return finish({ kind: "duplicate" as const });
  }
  if (!afterApproval && verdict.decision === "review") {
    try {
      requestReefReview(
        tx,
        5,
        command.input.reviewMaxEntries,
        { ...binding, verdict, proposalEntry: prepared.proposalEntry },
        {
          key: scope.peerKey,
          revision: prepared.peerRevision,
        },
      );
    } catch (error) {
      if (!(error instanceof ReefReviewCapacityError)) {
        throw error;
      }
      return finish({ kind: "review-capacity" as const });
    }
    return finish(reviewFailure(binding.approvalDigest, false, verdict));
  }
  const envelope = command.input.envelope;
  if (!envelope) {
    return finish({ kind: "composition-failed" as const });
  }
  event("envelope", { id: binding.id, approvalDigest: binding.approvalDigest, envelope });
  tx.set(
    1,
    deliveryKey,
    ReefOutboundDeliverySchema.parse({
      bodyHash: binding.bodyHash,
      textHash: command.input.textHash,
      recipient,
      sentAt: now,
      ...(command.input.resendDisabled ? { resendDisabled: true } : {}),
    }),
  );
  if (afterApproval) {
    tx.delete(5, binding.approvalDigest);
  }
  return finish({ kind: "recorded" as const });
}
