import type {
  InternalGetReplyOptions,
  ReplySessionBinding,
} from "../../auto-reply/reply/get-reply.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createAbortError } from "../../infra/abort-signal.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { adoptExecRequestSession } from "../../infra/exec-request-context.js";
import {
  captureSessionTarget,
  type SessionEffectRef,
} from "../../sessions/session-controller.lifecycle.js";
import {
  getRpcSourceIdentity,
  isRpcSourceRegistered,
  updateRpcSourceSessionId,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import { bindSessionControllerEntryTarget } from "../../sessions/session-controller.state.js";
import { readChatSendSessionAdoption } from "../chat-send-session-adoption.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export function bindChatSendPreparedSession(params: {
  runId: string;
  sessionKey: string;
  sourceRef: RpcSourceRef;
  lifecycleGeneration: string;
  admission: Pick<SessionEffectRef, "isActive">;
}): (binding: ReplySessionBinding) => void {
  const { sourceRef } = params;
  let requestSessionId = getRpcSourceIdentity(sourceRef).sessionId;
  return (binding) => {
    const input = sourceRef.input;
    const operation = input.claim?.operation;
    if (binding.sessionKey !== params.sessionKey) {
      return;
    }
    if (
      !isRpcSourceRegistered(sourceRef) ||
      params.lifecycleGeneration !== getAgentEventLifecycleGeneration() ||
      !params.admission.isActive() ||
      input.abortSignal.aborted ||
      input.phase === "consumed" ||
      input.retirementRequested ||
      input.custody.cancellationRetired ||
      input.withdrawalHolds > 0 ||
      operation?.abortFrozen ||
      operation?.result ||
      sourceRef.adapter.projectSessionTerminalPending ||
      sourceRef.adapter.projectSessionTerminalPersisted
    ) {
      throw createAbortError("chat session preparation no longer owns its admission");
    }
    adoptExecRequestSession({
      runId: params.runId,
      previousSessionId: requestSessionId,
      sessionId: binding.sessionId,
    });
    const owner = input.mailbox.owner;
    const target = owner.target;
    if (!target) {
      throw new Error("Prepared RPC source lost its physical target");
    }
    bindSessionControllerEntryTarget(
      owner,
      captureSessionTarget({
        storeScope: target.storeScope,
        sessionKey: target.sessionKey,
        aliases: target.aliases,
        agentId: target.agentId,
        incarnation: binding.sessionId,
      }),
    );
    updateRpcSourceSessionId(sourceRef, binding.sessionId);
    requestSessionId = binding.sessionId;
  };
}

export function createChatSendSessionInitialization(params: {
  sessionKey: string;
  agentId: string;
  needsCreationBinding: boolean;
  assertAdoptedSessionSettings: (
    entry: Pick<SessionEntry, "permissionMode" | "toolOverrides">,
  ) => void;
  assertCreationDefaultCurrent?: () => void;
  authorization: GatewayRequestHandlerOptions["sessionMutationAuthorization"];
  getSessionInitializationOptions: () => Pick<
    InternalGetReplyOptions,
    | "requestedSessionId"
    | "resumeRequestedSession"
    | "expectedExistingSessionId"
    | "pinExpectedExistingSession"
    | "newlyCreatedSessionId"
    | "recordedSessionActivity"
  >;
}): () => ReturnType<typeof params.getSessionInitializationOptions> &
  Pick<
    InternalGetReplyOptions,
    | "adoptConcurrentSessionCreation"
    | "bindSessionCreation"
    | "onDatabaseRegistration"
    | "onSessionCreated"
  > {
  const { authorization } = params;
  const target = { sessionKey: params.sessionKey, agentId: params.agentId };
  const adoptConcurrentSessionCreation = readChatSendSessionAdoption(authorization);
  return () => ({
    ...params.getSessionInitializationOptions(),
    onDatabaseRegistration: authorization?.followRegistration
      ? (change) => authorization.followRegistration?.(target, change)
      : undefined,
    ...(params.needsCreationBinding &&
    (authorization?.bindCreation || params.assertCreationDefaultCurrent)
      ? {
          bindSessionCreation: (operation) => {
            authorization?.bindCreation?.(target, operation);
            return () => {
              authorization?.assertCurrent?.();
              params.assertCreationDefaultCurrent?.();
            };
          },
          onSessionCreated: (created) => {
            authorization?.recordCreatedSession?.(created);
          },
          ...(adoptConcurrentSessionCreation
            ? {
                adoptConcurrentSessionCreation: async () =>
                  await adoptConcurrentSessionCreation({
                    ...target,
                    assertAdoptedEntry: params.assertAdoptedSessionSettings,
                  }),
              }
            : {}),
        }
      : {}),
  });
}
