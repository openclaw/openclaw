import type { RequesterOrigin } from "../agents/requester-origin.js";
import type { FollowupRun } from "../auto-reply/reply/queue/types.js";
import { resolveReplyToolPolicyCeilingOrigin } from "../auto-reply/reply/reply-operation-run-state.js";
import { conversationRouteContextFromMsgContext } from "../config/sessions/conversation-route-context.js";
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

function captureChatFacts(origin: RequesterOrigin | undefined): ChannelRequesterFacts {
  if (origin?.chatType === "direct") {
    return origin.conversationId ? { conversationId: origin.conversationId } : {};
  }
  if (!origin?.groupId) {
    return {};
  }
  // Some channels report a space's display name; the stored route context keeps only ids.
  const ids = conversationRouteContextFromMsgContext({
    Provider: origin.messageProvider ?? undefined,
    GroupSpace: origin.groupSpace ?? undefined,
    ThreadParentId: origin.groupParentId ?? undefined,
  });
  const groupSpace = ids?.guildId ?? ids?.teamId;
  return {
    groupId: origin.groupId,
    ...(ids?.parentPeerId ? { groupParentId: ids.parentPeerId } : {}),
    ...(groupSpace ? { groupSpace } : {}),
  };
}

type UnsavedFact = NonNullable<ChannelRequesterFacts["unsavedFacts"]>[number];
const UNSAVED_FACT_LABELS: Record<UnsavedFact, string> = {
  senderAliases: "its sender's other addresses",
  chat: "its chat's ids",
};

/**
 * Decodes as startup will. Facts that don't fit are left out, aliases first, and named in the
 * record: the requester still resumes, limited by every rule a missing fact could select.
 */
export function withChannelRequesterFacts(
  source: QueuedOperatorRecoverySource,
  origin: RequesterOrigin | undefined,
): QueuedOperatorRecoverySource {
  if (source.kind !== "channel" && source.kind !== "channel-owner") {
    return source;
  }
  const chat = captureChatFacts(origin);
  const senderAliases = origin?.senderAliases?.length ? [...origin.senderAliases] : undefined;
  // A turn that already resumed without a fact still doesn't know it.
  const alreadyUnsaved = (origin?.unknownPolicyFacts ?? []).filter((fact) => fact !== "replyChat");
  const omissions: UnsavedFact[][] = [
    [],
    ...(senderAliases ? [["senderAliases" as const]] : []),
    senderAliases ? ["senderAliases", "chat"] : ["chat"],
  ];
  for (const omitted of omissions) {
    const unsavedFacts = [...new Set([...alreadyUnsaved, ...omitted])];
    try {
      const decoded = decodeQueuedOperatorRecoverySource({
        ...source,
        ...(senderAliases && !omitted.includes("senderAliases") ? { senderAliases } : {}),
        ...(omitted.includes("chat") ? {} : chat),
        ...(unsavedFacts.length > 0 ? { unsavedFacts } : {}),
      });
      if (omitted.length > 0) {
        const missing = omitted.map((fact) => UNSAVED_FACT_LABELS[fact]).join(" and ");
        log.warn(`saved an interrupted turn without ${missing}: they are too large`);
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
