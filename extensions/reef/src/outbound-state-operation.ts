import type {
  PluginStateOperationCommand,
  PluginStateOperationTransaction,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { decryptAuditText } from "../protocol/audit.js";
import {
  bodyHash,
  REEF_ENVELOPE_MAX_AGE_SECONDS,
  validateMessageBody,
  type Envelope,
  type MessageBody,
} from "../protocol/envelope.js";
import type { Verdict } from "../protocol/guard.js";
import { formatHandleEpoch } from "../protocol/identity.js";
import {
  computeApprovalDigest,
  PipelineError,
  prepareOutboundProposal,
} from "../protocol/pipeline.js";
import {
  appendReefAuditEvents,
  findReefProposal,
  type ReefAuditCursor,
  type ReefAuditAppendEvent,
  type ReefAuditOperationConfig,
} from "./audit-state-operation.js";
import {
  matchesReefPeerIdentity,
  reefPeerIdentity,
  type ReefPeerIdentity,
} from "./friend-types.js";
import { parseReefReviewRecord, type ReefReviewRecord } from "./state-format.js";
import { requestReefReview, ReefReviewCapacityError } from "./state-operation.js";
import {
  ReefOutboundDeliverySchema,
  ReefPeerStateSchema,
  type ReefPeerStateSnapshot,
} from "./trust-store-format.js";

export type ReefOutboundFailure =
  | { kind: "unapproved" | "review-expired" | "peer-changed" | "duplicate" }
  | { kind: "awaiting-receipt" }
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
  binding: OutboundBinding;
  recipient: ReefPeerIdentity;
  afterApproval: false | "pending" | "approved";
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
      approveDigest?: string;
      resendDisabled?: true;
      from: string;
      body?: MessageBody;
      cursor?: ReefAuditCursor;
      senderSigningKeyLength: number;
      policyVersion: string;
      expectedRecipient?: ReefPeerIdentity;
    };
    output:
      | {
          kind: "prepared";
          prepared: ReefPreparedOutbound;
          recovered?: MessageBody;
          expiresAt?: number;
          resendDisabled?: true;
        }
      | { kind: "continue"; cursor: ReefAuditCursor }
      | { kind: "confirmed" }
      | ReefOutboundFailure;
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
    const to = formatHandleEpoch(input.peer, friend.keyEpoch);
    let body = input.body;
    let resendDisabled = input.resendDisabled;
    let expiresAt: number | undefined;
    if (input.approveDigest !== undefined) {
      const saved = findReefProposal(tx, input.audit, new Set([input.approveDigest]), input.cursor);
      if (saved?.kind === "continue") {
        return saved;
      }
      if (saved?.kind !== "found") {
        return { kind: "review-expired" };
      }
      expiresAt = saved.expiresAt;
      try {
        const { payload } = decryptAuditText(saved.entry, input.audit.auditKey).event;
        if (
          !isRecord(payload) ||
          payload.id !== input.id ||
          payload.from !== input.from ||
          payload.to !== to
        ) {
          return { kind: "review-expired" };
        }
        validateMessageBody(payload.body);
        if (bodyHash(payload.body) !== payload.bodyHash) {
          return { kind: "review-expired" };
        }
        body = payload.body;
        const disabled = payload.resendDisabled ?? (body.replyTo !== undefined && !body.thread);
        resendDisabled = disabled === true ? true : undefined;
      } catch {
        return { kind: "review-expired" };
      }
    }
    if (!body) {
      return { kind: "review-expired" };
    }
    let proposal;
    try {
      proposal = prepareOutboundProposal(
        { ...input, body, to, recipientEncryptionPublicKey: friend.x25519PublicKey },
        input.senderSigningKeyLength,
      );
    } catch (error) {
      if (!(error instanceof PipelineError)) {
        throw error;
      }
      return { kind: "pipeline", stage: error.stage, message: error.message };
    }
    const { checks, proposalHash } = proposal;
    const matchesProposal = (review: ReefReviewRecord["review"], digest: string) =>
      review.direction === "outbound" &&
      review.from === input.from &&
      review.to === to &&
      review.bodyHash === proposalHash &&
      review.approvalDigest === digest;
    const candidates =
      input.approveDigest === undefined && checks.allowed
        ? tx.entries<ReefReviewRecord>(5).filter(({ key, value }) => {
            const { review } = value;
            if (!input.resumeReview) {
              return (
                review.direction === "outbound" &&
                review.id === input.id &&
                review.to.startsWith(`${input.peer}#`)
              );
            }
            return (
              value.approved !== false &&
              matchesReviewedRecipient(value, input.peerKey, peerState.revision) &&
              matchesProposal(review, key) &&
              key ===
                computeApprovalDigest(
                  review.id,
                  input.from,
                  to,
                  "outbound",
                  proposalHash,
                  input.policyVersion,
                ) &&
              tx.lookup(1, `${input.peerKey}:${review.id}`) === undefined
            );
          })
        : [];
    let resumed = candidates[0];
    if (
      resumed &&
      !input.resumeReview &&
      resumed.value.approved === undefined &&
      now >= resumed.createdAt + REEF_ENVELOPE_MAX_AGE_SECONDS * 1000
    ) {
      return { kind: "review-expired" };
    }
    if (delivery !== undefined) {
      if (!input.resumeReview && resumed?.value.approved && !resumed.value.recipient) {
        const saved = ReefOutboundDeliverySchema.parse(delivery);
        if (
          !saved.rejection &&
          saved.bodyHash === proposalHash &&
          matchesReefPeerIdentity(friend, saved.recipient) &&
          saved.sentAt &&
          now < saved.sentAt + REEF_ENVELOPE_MAX_AGE_SECONDS * 1000
        ) {
          return { kind: "awaiting-receipt" };
        }
      }
      return { kind: "duplicate" };
    }
    if (resumed && (input.resumeReview || resumed.value.approved === true)) {
      const saved = findReefProposal(
        tx,
        input.audit,
        new Set(candidates.map(({ key }) => key)),
        input.cursor,
        !input.resumeReview && !resumed.value.recipient
          ? { id: input.id, bodyHash: proposalHash, signingKey: friend.ed25519PublicKey }
          : undefined,
      );
      if (saved?.kind === "continue" || saved?.kind === "confirmed") {
        return saved;
      }
      if (!saved && !input.resumeReview) {
        return { kind: "review-expired" };
      }
      resumed = candidates.find(({ key }) => key === saved?.digest);
      expiresAt = saved?.expiresAt;
    } else if (input.cursor && !input.approveDigest) {
      return { kind: "review-expired" };
    }
    if (!input.resumeReview && resumed && resumed.key !== proposal.approvalDigest) {
      return { kind: "review-expired" };
    }
    const id = resumed?.value.review.id ?? input.id;
    const approvalDigest = resumed?.key ?? proposal.approvalDigest;
    const binding: OutboundBinding = {
      id,
      from: input.from,
      to,
      direction: "outbound",
      bodyHash: proposalHash,
      approvalDigest,
    };
    const review = parseReefReviewRecord(resumed?.value ?? tx.lookup(5, approvalDigest));
    if (input.approveDigest !== undefined) {
      if (
        input.approveDigest !== approvalDigest ||
        !review ||
        review.approved !== undefined ||
        review.review.id !== id ||
        !matchesProposal(review.review, approvalDigest)
      ) {
        return { kind: "review-expired" };
      }
    } else {
      if (review && !review.approved) {
        return reviewFailure(approvalDigest, review.approved === false);
      }
      event("proposal", {
        id,
        from: input.from,
        to,
        bodyHash: proposalHash,
        approvalDigest,
        body,
        resendDisabled: input.resendDisabled === true,
      });
    }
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
    if (review) {
      if (!matchesReviewedRecipient(review, input.peerKey, peerState.revision)) {
        return finish({ kind: "review-expired" as const });
      }
      event("review_approval", { ...binding, approved: true });
    }
    return finish({
      kind: "prepared" as const,
      recovered: input.approveDigest ? body : undefined,
      expiresAt,
      resendDisabled,
      prepared: {
        binding,
        recipient: reefPeerIdentity(friend),
        afterApproval: review ? (review.approved ? "approved" : "pending") : false,
        peerRevision: peerState.revision,
      } satisfies ReefPreparedOutbound,
    });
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
  const review = parseReefReviewRecord(tx.lookup(5, binding.approvalDigest));
  if (
    (review && !matchesReviewedRecipient(review, scope.peerKey, prepared.peerRevision)) ||
    (afterApproval === "pending" && (!review || review.approved !== undefined)) ||
    (afterApproval === "approved" && review?.approved !== true) ||
    (!afterApproval && review)
  ) {
    return finish(reviewFailure(binding.approvalDigest, review?.approved === false, verdict));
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
        { ...binding, verdict },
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
  if (review) {
    tx.set(5, binding.approvalDigest, { review: review.review, approved: true });
  }
  return finish({ kind: "recorded" as const });
}
