import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { captureExecRequestCancellation } from "../agents/bash-process-control.js";
import { abortControlledSubagents } from "../agents/subagents/cancel-descendants.js";
import { isSessionDeliveryGenerationRevokedError } from "../config/sessions/session-delivery-generation-errors.js";
import type { TranscriptPin } from "../config/sessions/session-delivery-generation.types.js";
import { captureSessionEntryView } from "../config/sessions/session-entry-view.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../config/sessions/transcript-lease.js";
import {
  matchesSessionTranscriptAddress,
  sameSessionTranscriptStorePath,
} from "../config/sessions/transcript-store-identity.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  matchesOperatorStartedWork,
  type OperatorStartedWorkSelector,
  type SessionWriteStartFacts,
} from "../infra/exec-request-context.js";
import type { GatewayAccessGrantTerminationResult } from "../plugins/gateway-access-policy.types.js";
import { runWithRetainedGatewayRootWork } from "../process/gateway-work-admission.js";
import { chatRef, type ChatRef } from "../sessions/chat-ref.js";
import { trackSessionControllerSourceWork } from "../sessions/session-controller.mailbox.js";
import {
  getRpcSourceIdentity,
  isEnqueuedRpcSource,
  listRpcSourceEntries,
  type RpcSourceRef,
} from "../sessions/session-controller.rpc-sources.js";
import { getOperationBackendRunIds } from "../sessions/session-controller.state.js";
import {
  captureSessionControllerStop,
  captureSessionControllerStopCandidates,
  stopSession,
} from "../sessions/session-controller.stop.js";
import { getResidentUserProfileDisplay } from "../state/user-profile-list.js";
import {
  waitForChatAbortAcknowledgment,
  waitForChatAbortTerminalPersistence,
} from "./chat-abort-lifecycle-internal.js";
import { createChatAbortOps } from "./chat-abort-ops.js";
import { createChatAbortSignalReason } from "./chat-abort.js";
import { accessLossStopText } from "./operator-refusal.js";
import { stopExactClientRun } from "./server-methods/chat-abort-exact-run.js";
import { prepareChatAbortSessionSnapshot } from "./server-methods/chat-aborted-partial.js";
import { injectGatewayAssistantMessage } from "./server-methods/chat-inject.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { captureGatewayScopeMatcher } from "./session-runtime-scope.js";
import { stopWorkerProcessesStartedBy } from "./worker-environments/stop-requester-processes.js";

/** Stop labels on the aborted run; its partial output shows as interrupted. */
type AccessLossStopReason = "access-removed" | "access-reduced";

/** The conversation a stopped run belonged to: its key and the incarnation reset retires. */
type StoppedConversation = { chat: ChatRef; pin: TranscriptPin & { sessionId: string } };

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
  params: OperatorStartedWorkSelector & {
    session?: ChatRef & { sessionId: string };
    stopReason: AccessLossStopReason;
    lostWriteAccess?: (initiator: AdmittedRunOperatorAuthority) => boolean;
    lostWorkerWriteAccess?: (facts: SessionWriteStartFacts) => boolean;
    sessionLifecycleFence?: { lifecycleRevision?: string; assertCurrent: () => void };
  },
): Promise<GatewayAccessGrantTerminationResult> {
  const { session: selectedSession } = params;
  params.sessionLifecycleFence?.assertCurrent();
  const startedBy = (
    identity: { sessionKey?: string; agentId?: string; sessionId?: string; storePath?: string },
    initiator?: AdmittedRunOperatorAuthority,
  ) =>
    matchesOperatorStartedWork(params, initiator) &&
    (!params.lostWriteAccess || Boolean(initiator && params.lostWriteAccess(initiator))) &&
    (selectedSession === undefined || matchesSessionTranscriptAddress(identity, selectedSession));
  const matchesGateway = captureGatewayScopeMatcher(context.resolveGatewayContext);
  // Queued input is not started work; its own start is admitted again.
  const registered = listRpcSourceEntries();
  const registeredInputs = new Set(registered.map(([, entry]) => entry.input));
  const runs = registered.filter(
    ([, entry]) =>
      matchesGateway(entry.input) &&
      !isEnqueuedRpcSource(entry) &&
      startedBy(getRpcSourceIdentity(entry), entry.adapter.initiatingPersonalOperator),
  );
  // Ordinary channel turns have the same controller owner without an RPC projection.
  const direct = [
    ...new Set(
      captureSessionControllerStopCandidates({
        resolveGatewayContext: context.resolveGatewayContext,
      }).flatMap(({ capture }) => capture.activeInputs),
    ),
  ]
    .filter((input) => !registeredInputs.has(input))
    .map((input) => ({ input, adapter: input.sourceAdapter ?? {} }))
    .filter((entry) =>
      startedBy(getRpcSourceIdentity(entry), entry.adapter.initiatingPersonalOperator),
    );
  const commands = captureExecRequestCancellation(
    selectedSession ?? {},
    (identity) => startedBy(identity, identity.initiatingPersonalOperator),
    { includeIndependentServices: true },
  );
  // The owners above are now fixed; never select replacement work after this check.
  params.sessionLifecycleFence?.assertCurrent();
  context.sessionActivitySummaries?.stopMatching(
    (target, initiator) =>
      startedBy(target, initiator) &&
      (!params.sessionLifecycleFence ||
        target.lifecycleRevision === params.sessionLifecycleFence.lifecycleRevision),
  );
  commands.cancel();
  const settlementFailures: unknown[] = [];
  const stopped = await Promise.all(
    [
      ...runs.map(([runId, active]) => ({ runId, active, rpc: true })),
      ...direct.map((active) => ({ runId: active.input.instance.id, active, rpc: false })),
    ].map(({ runId, active, rpc }) => {
      const fence = params.sessionLifecycleFence;
      const exactFence = fence && {
        lifecycleRevision: fence.lifecycleRevision,
        assertCurrent: () => {
          fence.assertCurrent();
          if (!startedBy(getRpcSourceIdentity(active), active.adapter.initiatingPersonalOperator)) {
            throw new Error("Audience Stop requester authority changed");
          }
        },
      };
      return stopRun(context, runId, active, params.stopReason, rpc, exactFence).catch(
        (error: unknown) => {
          settlementFailures.push(error);
          context.logGateway.warn(
            `Could not stop run ${runId} after access loss: ${formatErrorMessage(error)}`,
          );
          return undefined;
        },
      );
    }),
  );
  await commands.settle().catch((error: unknown) => {
    settlementFailures.push(error);
    context.logGateway.warn(`Commands stopped after access loss: ${formatErrorMessage(error)}`);
  });
  const workerResult = await stopWorkerProcessesStartedBy(context, params).catch(
    (error: unknown): { unconfirmed: boolean; workerIds: string[] } => {
      settlementFailures.push(error);
      context.logGateway.warn(
        `Worker commands stopped after access loss: ${formatErrorMessage(error)}`,
      );
      return { unconfirmed: true, workerIds: [] };
    },
  );
  const { workerIds } = workerResult;
  const bySession = new Map<
    string,
    {
      agentId?: string;
      sessionKey: string;
      runs: number;
      saves: Promise<unknown>[];
      conversation?: StoppedConversation;
      profileId?: string;
    }
  >();
  for (const session of stopped) {
    if (!session) {
      continue;
    }
    const groupKey = JSON.stringify([
      session.agentId,
      session.conversation?.chat.storePath,
      session.sessionKey,
      session.conversation?.pin.sessionId,
      session.conversation?.pin.lifecycleRevision,
    ]);
    let group = bySession.get(groupKey);
    if (!group) {
      group = {
        agentId: session.agentId,
        sessionKey: session.sessionKey,
        profileId: session.profileId,
        runs: 0,
        saves: [],
      };
      bySession.set(groupKey, group);
    }
    // Runs in one session share its conversation; keep the first snapshot that resolved it.
    group.conversation ??= session.conversation;
    group.runs++;
    if (session.deferredSave) {
      group.saves.push(session.deferredSave);
    }
  }
  for (const {
    sessionKey: stoppedKey,
    agentId,
    runs: count,
    saves,
    conversation,
    profileId,
  } of bySession.values()) {
    // A stopped run recorded this profile when it started, so its display entry exists.
    const name =
      (profileId && getResidentUserProfileDisplay(profileId).displayName) || "a former member";
    const warn = (message: string) =>
      context.logGateway.warn(`Could not record stopped runs in ${stoppedKey}: ${message}`);
    if (!conversation) {
      warn("the stopped conversation could not be identified");
      continue;
    }
    const recordNotice = async () => {
      if (!conversation) {
        warn("the stopped run's physical conversation is unavailable");
        return;
      }
      // Reset keeps the transcript id and starts a new conversation; the notice belongs to the
      // one these runs were stopped in, so it holds that conversation's incarnation.
      // Accepted edges: an incognito session's lease checks only at acquire, so a reset (a
      // delete) after it logs a warning instead of the info line, and a re-created incognito
      // session under the same key is not fenced. A reset racing an unrelated inject failure
      // is logged as a reset.
      let lease: TranscriptLease | undefined;
      try {
        lease = await acquireTranscriptLease(conversation.chat, conversation.pin, {
          exact: "lifecycle",
        });
        const notice = await injectGatewayAssistantMessage(
          context,
          {
            sessionKey: stoppedKey,
            agentId,
            expectedTarget: {
              ...conversation.chat,
              sessionId: conversation.pin.sessionId,
              lifecycleRevision: conversation.pin.lifecycleRevision ?? undefined,
            },
            message: accessLossStopText(count, name),
            literal: true,
          },
          lease.assertCurrent,
        );
        if (!notice.ok) {
          // The inject reports a revoked hold as an ordinary failure; ask the hold itself.
          lease.assertCurrent();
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
  return settlementFailures.length || workerResult.unconfirmed
    ? { status: "unconfirmed", ...(workerIds.length ? { workerIds } : {}) }
    : { status: "stopped" };
}

/** The ordinary exact-run Stop: partial output, its children, then transcript settlement. */
async function stopRun(
  context: GatewayRequestContext,
  runId: string,
  active: RpcSourceRef,
  stopReason: AccessLossStopReason,
  rpc: boolean,
  lifecycleFence?: { lifecycleRevision?: string; assertCurrent: () => void },
) {
  const { sessionKey, agentId, sessionId, storePath } = getRpcSourceIdentity(active);
  const cfg = context.getRuntimeConfig();
  // Reset joins this source before rotating its incarnation. Cancel before transcript I/O.
  const snapshot = prepareChatAbortSessionSnapshot({ cfg, key: sessionKey, agentId });
  trackSessionControllerSourceWork(active.input, snapshot);
  const directStop = rpc
    ? undefined
    : await stopDirectSource(context, active, stopReason, lifecycleFence);
  const { aborted, descendants, failure } =
    directStop ??
    (await stopExactClientRun({
      ops: createChatAbortOps(context),
      cfg,
      runId,
      active,
      stopReason,
      diagnosticReason: "authority-revoked",
      lifecycleRevision: lifecycleFence?.lifecycleRevision,
      assertCurrent: lifecycleFence?.assertCurrent,
      hookContext: {},
      stoppedSession: { agentId, sessionKey },
    }));
  if (aborted && rpc) {
    await waitForChatAbortTerminalPersistence(active);
  }
  if (failure) {
    throw failure.error;
  }
  if (descendants?.status === "error") {
    throw new Error(descendants.error);
  }
  const session = await snapshot;
  const stoppedIn = session.ok ? session.value : undefined;
  const stoppedStorePath = stoppedIn?.readSource?.path ?? stoppedIn?.storePath;
  const conversation: StoppedConversation | undefined =
    stoppedStorePath &&
    stoppedIn?.entry &&
    sessionId !== undefined &&
    captureSessionEntryView({ sessionId }, ["sessionId"]).matches(stoppedIn?.entry) &&
    (!lifecycleFence ||
      (stoppedIn.entry.lifecycleRevision ?? null) === (lifecycleFence.lifecycleRevision ?? null)) &&
    sameSessionTranscriptStorePath(storePath, stoppedStorePath)
      ? {
          chat: chatRef({
            agentId: stoppedIn.agentId,
            storePath: stoppedStorePath,
            sessionKey: stoppedIn.canonicalKey,
          }),
          pin: {
            sessionId: stoppedIn.entry.sessionId,
            lifecycleRevision: stoppedIn.entry.lifecycleRevision,
          },
        }
      : undefined;
  // The run's producer saves its partial; the notice orders after that save.
  return aborted
    ? {
        sessionKey,
        agentId,
        profileId: active.adapter.initiatingPersonalOperator?.profileId,
        conversation,
        deferredSave: directStop?.settled ?? active.adapter.abortedPartialSave,
      }
    : undefined;
}

/** The controller owns cancellation even when a channel has no protocol run index. */
async function stopDirectSource(
  context: GatewayRequestContext,
  active: RpcSourceRef,
  stopReason: AccessLossStopReason,
  lifecycleFence?: { lifecycleRevision?: string; assertCurrent: () => void },
) {
  const operation = active.input.claim?.operation;
  const runIds = operation ? [...(getOperationBackendRunIds(operation) ?? [])] : [];
  const { sessionKey, sessionId, agentId } = getRpcSourceIdentity(active);
  let aborted = false;
  const result = await stopSession({
    source: "mutation",
    assertCurrent: lifecycleFence?.assertCurrent,
    mutation: { cancelQueued: false, stopChildren: true },
    cause: "authority-revoked",
    reason: createChatAbortSignalReason(stopReason, "authority-revoked"),
    capture: captureSessionControllerStop({ inputs: [active.input], includeQueued: false }),
    onCancelled: (target) => {
      if (target === active.input || target === operation) {
        aborted = true;
      }
    },
    continueChildStop: () => aborted,
    stopChildren: async (applyParentStop) => {
      if (!runIds.length) {
        await applyParentStop();
        return { stopped: 0, failed: 0 };
      }
      const results = await Promise.all(
        runIds.map((requesterTurnRunId) =>
          abortControlledSubagents({
            cfg: context.getRuntimeConfig(),
            sessionKey,
            sessionId,
            agentId,
            requesterTurnRunId,
            lifecycleRevision: lifecycleFence?.lifecycleRevision,
            assertCurrent: lifecycleFence?.assertCurrent,
            beforeKill: applyParentStop,
            parentStopAccepted: () => aborted,
          }),
        ),
      );
      return {
        stopped: results.reduce((sum, child) => sum + (child?.killed ?? 0), 0),
        failed: results.reduce(
          (sum, child) => sum + (child?.status === "error" ? child.failed : 0),
          0,
        ),
      };
    },
  }).completed;
  return {
    aborted,
    descendants: undefined,
    failure:
      result.childFailures > 0
        ? { error: new Error(`${result.childFailures} child stops failed`) }
        : undefined,
    settled: result.settled,
  };
}
