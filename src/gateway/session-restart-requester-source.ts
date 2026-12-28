import type { RequesterOrigin } from "../agents/requester-origin.js";
import type { FollowupRun } from "../auto-reply/reply/queue/types.js";
import { resolveReplyToolPolicyCeilingOrigin } from "../auto-reply/reply/reply-operation-run-state.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import {
  getSessionControllerEntryForOperation,
  isCurrentSessionControllerOperation,
} from "../sessions/session-controller.identity.js";
import { readReplyOperationPermissionCeiling } from "../sessions/session-controller.message-injection.js";
import {
  decodeQueuedOperatorRecoverySource,
  type ChannelRequesterFacts,
  type QueuedOperatorRecoverySource,
} from "./operator-run-recovery-source.codec.js";
import { captureOrdinaryOperatorRecoverySource } from "./operator-run-recovery-source.js";

const log = createSubsystemLogger("gateway/restart-resume");

function captureChannelRequesterFacts(origin: RequesterOrigin | undefined): ChannelRequesterFacts {
  return {
    ...(origin?.senderAliases?.length ? { senderAliases: [...origin.senderAliases] } : {}),
    // Group tool policy resolves from the session; only a direct chat's policy needs its id.
    ...(origin?.chatType === "direct" && origin.conversationId
      ? { conversationId: origin.conversationId }
      : {}),
  };
}

/**
 * Decodes as startup will. Facts that don't fit are left out, aliases first, so the requester still
 * resumes; an alias rule is then missed, as it was before aliases were saved.
 */
export function withChannelRequesterFacts(
  source: QueuedOperatorRecoverySource,
  origin: RequesterOrigin | undefined,
): QueuedOperatorRecoverySource {
  if (source.kind !== "channel" && source.kind !== "channel-owner") {
    return source;
  }
  const facts = captureChannelRequesterFacts(origin);
  for (const saved of [facts, { conversationId: facts.conversationId }, {}]) {
    try {
      const decoded = decodeQueuedOperatorRecoverySource({ ...source, ...saved });
      if (saved !== facts) {
        log.warn(
          "saved an interrupted turn without all of its sender's addresses: they are too large",
        );
      }
      return decoded;
    } catch {}
  }
  return { kind: "unavailable", reason: "decode-failed" };
}

export function readTurnRequesterOrigin(run: FollowupRun["run"]): RequesterOrigin | undefined {
  return resolveReplyToolPolicyCeilingOrigin(run) ?? run.requesterOrigin;
}

export function captureSessionRestartOperatorSource(
  operation: ReplyOperation | undefined,
): QueuedOperatorRecoverySource | undefined {
  if (!operation) {
    return undefined;
  }
  try {
    // A run started by a restricted session resumes under that session's ceiling.
    const permissionCeiling = readReplyOperationPermissionCeiling(operation);
    const capture = (
      authority: Parameters<typeof captureOrdinaryOperatorRecoverySource>[0],
      requesterOrigin: RequesterOrigin | undefined,
    ) => {
      const source = withChannelRequesterFacts(
        captureOrdinaryOperatorRecoverySource(authority) ?? {
          kind: "unavailable",
          reason: "no-source",
        },
        requesterOrigin,
      );
      return permissionCeiling ? { ...source, permissionCeiling } : source;
    };
    const requester = operation.personalToolParticipants?.resolve(undefined, {
      allowTurnOwner: () => true,
    });
    if (requester) {
      const active = isCurrentSessionControllerOperation(operation)
        ? getSessionControllerEntryForOperation(operation).mailbox?.claim
        : undefined;
      const run =
        active?.operation === operation && active.sources.length === 1
          ? active.sources[0]?.run
          : undefined;
      return capture(
        requester.operatorAuthority,
        (run && resolveReplyToolPolicyCeilingOrigin(run)) ?? requester.requesterOrigin,
      );
    }
    const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
    if (claim?.operation !== operation || claim.released || claim.releaseRequested) {
      return { kind: "unavailable", reason: "no-source" };
    }
    const sources = claim.sources;
    return capture(
      sources.length === 1
        ? sources[0]?.operatorAuthority
        : sources.length === 0 && claim.inputs.length === 1
          ? claim.inputs[0]?.sourceAdapter?.admittedOperatorAuthority
          : undefined,
      sources.length === 1 && sources[0] ? readTurnRequesterOrigin(sources[0].run) : undefined,
    );
  } catch {
    return { kind: "unavailable", reason: "no-source" };
  }
}
