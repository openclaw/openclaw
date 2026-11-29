import { captureExecRequestCancellation } from "../agents/bash-process-control.js";
import { isSessionDeliveryGenerationRevokedError } from "../config/sessions/session-delivery-generation-errors.js";
import type { TranscriptPin } from "../config/sessions/session-delivery-generation.types.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../config/sessions/transcript-lease.js";
import { formatErrorMessage } from "../infra/errors.js";
import { runWithRetainedGatewayRootWork } from "../process/gateway-work-admission.js";
import { chatRef, type ChatRef } from "../sessions/chat-ref.js";
import {
  getRpcSourceIdentity,
  isRpcSourceQueued,
  listRpcSourceEntries,
  type RpcSourceRef,
} from "../sessions/session-controller.rpc-sources.js";
import { getResidentUserProfileDisplay } from "../state/user-profile-list.js";
import {
  waitForChatAbortAcknowledgment,
  waitForChatAbortTerminalPersistence,
} from "./chat-abort-lifecycle-internal.js";
import { createChatAbortOps } from "./chat-abort-ops.js";
import { accessLossStopText } from "./operator-refusal.js";
import { stopExactClientRun } from "./server-methods/chat-abort-exact-run.js";
import {
  captureAbortedPartial,
  deferAbortedPartialPersistence,
  prepareChatAbortSessionSnapshot,
  type AbortedPartialSnapshot,
} from "./server-methods/chat-aborted-partial.js";
import { injectGatewayAssistantMessage } from "./server-methods/chat-inject.js";
import { persistAbortedPartials } from "./server-methods/chat-transcript-persistence.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { captureGatewayScopeMatcher } from "./session-runtime-scope.js";

/** Stop labels on the aborted run; its partial output shows as interrupted. */
type AccessLossStopReason = "access-removed" | "access-reduced";

/** The conversation a stopped run belonged to: its key and the incarnation reset retires. */
type StoppedConversation = { chat: ChatRef; pin: TranscriptPin };

/**
 * Stops the work one person started, because a permission writer removed or lowered that
 * person's access (AGENTS.md "Decide authority once"). Only permission writers call it, after
 * their write commits. It selects work by the requester that admission recorded when the work
 * started, and never reads roles, membership or admission, so it cannot become a re-check.
 *
 * Accepted edge: admission records the requester after awaited preparation. A run admitted with
 * the old access in the same instant as the write is not recorded yet, so it finishes.
 */
export async function stopWorkStartedBy(
  context: GatewayRequestContext,
  params: { profileId: string; sessionKey?: string; stopReason: AccessLossStopReason },
): Promise<void> {
  const { profileId, sessionKey } = params;
  const startedBy = (identity: { sessionKey?: string }, initiator?: { profileId?: string }) =>
    initiator?.profileId === profileId &&
    (sessionKey === undefined || identity.sessionKey === sessionKey);
  const matchesGateway = captureGatewayScopeMatcher(context.resolveGatewayContext);
  // Queued input is not started work; its own start is admitted again.
  const runs = listRpcSourceEntries().filter(
    ([, entry]) =>
      matchesGateway(entry.input) &&
      !isRpcSourceQueued(entry) &&
      startedBy(getRpcSourceIdentity(entry), entry.adapter.initiatingPersonalOperator),
  );
  const commands = captureExecRequestCancellation(sessionKey ? { sessionKey } : {}, (identity) =>
    startedBy(identity, identity.initiatingPersonalOperator),
  );
  commands.cancel();
  const stopped = await Promise.all(
    runs.map(([runId, active]) =>
      stopRun(context, runId, active, params.stopReason).catch((error: unknown) => {
        context.logGateway.warn(
          `Could not stop run ${runId} after access loss: ${formatErrorMessage(error)}`,
        );
        return undefined;
      }),
    ),
  );
  await commands.settle().catch((error: unknown) => {
    context.logGateway.warn(`Commands stopped after access loss: ${formatErrorMessage(error)}`);
  });
  const bySession = new Map<
    string,
    {
      agentId?: string;
      runs: number;
      saves: Promise<void>[];
      conversation?: StoppedConversation;
    }
  >();
  for (const session of stopped) {
    if (!session) {
      continue;
    }
    let group = bySession.get(session.sessionKey);
    if (!group) {
      group = { agentId: session.agentId, runs: 0, saves: [] };
      bySession.set(session.sessionKey, group);
    }
    // Runs in one session share its conversation; keep the first snapshot that resolved it.
    group.conversation ??= session.conversation;
    group.runs++;
    if (session.deferredSave) {
      group.saves.push(session.deferredSave);
    }
  }
  for (const [stoppedKey, { agentId, runs: count, saves, conversation }] of bySession) {
    // A stopped run recorded this profile when it started, so its display entry exists.
    const name = getResidentUserProfileDisplay(profileId).displayName ?? "a former member";
    const warn = (message: string) =>
      context.logGateway.warn(`Could not record stopped runs in ${stoppedKey}: ${message}`);
    const recordNotice = async () => {
      // Reset keeps the transcript id and starts a new conversation; the notice belongs to the
      // one these runs were stopped in, so it holds that conversation's incarnation.
      // Accepted edges: an incognito session's lease checks only at acquire, so a reset (a
      // delete) after it logs a warning instead of the info line, and a re-created incognito
      // session under the same key is not fenced. A reset racing an unrelated inject failure
      // is logged as a reset.
      let lease: TranscriptLease | undefined;
      try {
        lease =
          conversation &&
          (await acquireTranscriptLease(conversation.chat, conversation.pin, {
            exact: "lifecycle",
          }));
        const notice = await injectGatewayAssistantMessage(
          context,
          {
            sessionKey: stoppedKey,
            agentId,
            message: accessLossStopText(count, name),
            literal: true,
          },
          lease?.assertCurrent,
        );
        if (!notice.ok) {
          // The inject reports a revoked hold as an ordinary failure; ask the hold itself.
          lease?.assertCurrent();
          warn(notice.error.message);
        }
      } catch (error) {
        if (!isSessionDeliveryGenerationRevokedError(error)) {
          warn(formatErrorMessage(error));
          return;
        }
        context.logGateway.info(
          `Access-loss notice not recorded in ${stoppedKey}: the conversation was reset or deleted.`,
        );
      } finally {
        lease?.release();
      }
    };
    // A producer can retain execution after cancellation. Only its session notice waits for it,
    // and a producer that never finishes still gets its notice at the Stop acknowledgment bound.
    if (saves.length) {
      void context
        .trackExecution(() =>
          runWithRetainedGatewayRootWork(() =>
            waitForChatAbortAcknowledgment(Promise.all(saves))
              .catch(() => undefined)
              .then(recordNotice),
          ),
        )
        .catch((error: unknown) => warn(formatErrorMessage(error)));
    } else {
      await recordNotice();
    }
  }
}

/** The ordinary exact-run Stop: partial output, its children, then transcript settlement. */
async function stopRun(
  context: GatewayRequestContext,
  runId: string,
  active: RpcSourceRef,
  stopReason: AccessLossStopReason,
) {
  const { sessionKey, sessionId, agentId } = getRpcSourceIdentity(active);
  const cfg = context.getRuntimeConfig();
  const session = await prepareChatAbortSessionSnapshot({ cfg, key: sessionKey, agentId });
  let snapshot: AbortedPartialSnapshot | undefined;
  const { aborted, descendants, failure } = await stopExactClientRun({
    ops: createChatAbortOps(context),
    cfg,
    runId,
    active,
    stopReason,
    hookContext: {},
    stoppedSession: { agentId, sessionKey },
    onAbortPrepared: () => {
      const text = context.chatRunState.resolveBuffer(runId, { final: true }).text;
      if (active.adapter.controlUiVisible === false || !text?.trim()) {
        return undefined;
      }
      snapshot = captureAbortedPartial({
        runId,
        sessionKey,
        sessionId,
        agentId,
        text,
        abortOrigin: "rpc",
        resolveTerminalProducer: active.adapter.resolveTerminalProducer,
        session,
      });
      return deferAbortedPartialPersistence(snapshot, context);
    },
  });
  if (aborted) {
    await Promise.all([
      snapshot && persistAbortedPartials({ context, snapshots: [snapshot] }),
      waitForChatAbortTerminalPersistence(active),
    ]);
  }
  if (failure) {
    throw failure.error;
  }
  if (descendants?.status === "error") {
    throw new Error(descendants.error);
  }
  const stoppedIn = session.ok ? session.value : undefined;
  const conversation: StoppedConversation | undefined =
    stoppedIn?.storePath && stoppedIn.entry?.sessionId
      ? {
          chat: chatRef({
            agentId: stoppedIn.agentId,
            storePath: stoppedIn.storePath,
            sessionKey: stoppedIn.canonicalKey,
          }),
          pin: {
            sessionId: stoppedIn.entry.sessionId,
            lifecycleRevision: stoppedIn.entry.lifecycleRevision,
          },
        }
      : undefined;
  return aborted
    ? {
        sessionKey,
        agentId,
        conversation,
        deferredSave: snapshot?.ok ? snapshot.settlement.deferred : undefined,
      }
    : undefined;
}
