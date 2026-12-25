import type { RequesterOrigin } from "../agents/requester-origin.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { getSessionControllerEntryForOperation } from "../sessions/session-controller.identity.js";
import { readReplyOperationPermissionCeiling } from "../sessions/session-controller.message-injection.js";
import type {
  ChannelRequesterFacts,
  QueuedOperatorRecoverySource,
} from "./operator-run-recovery-source.codec.js";
import { captureOrdinaryOperatorRecoverySource } from "./operator-run-recovery-source.js";

// What the requester's message said beyond its sender id, read from the origin the turn was
// admitted with, so a resumed turn applies the same sender- and chat-keyed tool policy.
function captureChannelRequesterFacts(origin: RequesterOrigin | undefined): ChannelRequesterFacts {
  return {
    ...(origin?.senderAliases?.length ? { senderAliases: [...origin.senderAliases] } : {}),
    // Group tool policy resolves from the session; only a direct chat's policy needs its id.
    ...(origin?.chatType === "direct" && origin.conversationId
      ? { conversationId: origin.conversationId }
      : {}),
  };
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
      const captured: QueuedOperatorRecoverySource = captureOrdinaryOperatorRecoverySource(
        authority,
      ) ?? { kind: "unavailable", reason: "no-source" };
      const source =
        captured.kind === "channel" || captured.kind === "channel-owner"
          ? { ...captured, ...captureChannelRequesterFacts(requesterOrigin) }
          : captured;
      return permissionCeiling ? { ...source, permissionCeiling } : source;
    };
    const requester = operation.personalToolParticipants?.resolve(undefined, {
      allowTurnOwner: () => true,
    });
    if (requester) {
      return capture(requester.operatorAuthority, requester.requesterOrigin);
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
      sources.length === 1 ? sources[0]?.run.requesterOrigin : undefined,
    );
  } catch {
    return { kind: "unavailable", reason: "no-source" };
  }
}
