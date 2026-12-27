import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import {
  captureExecRequestCancellation,
  stopRestoredExecServices,
} from "../agents/bash-process-control.js";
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
import {
  requestActiveCronJobCancellation,
  requestActiveCronJobCancellationsFor,
} from "../cron/active-jobs.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  matchesOperatorStartedWork,
  type SessionWriteStartFacts,
} from "../infra/exec-request-context.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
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
import { sameScheduleLineage } from "./openclaw-id/schedule-lineage.js";
import {
  accessLossStopText,
  AUTOMATION_ROLE_LOWERED_TEXT,
  deviceRemovedStopText,
} from "./operator-refusal.js";
import { stopExactClientRun } from "./server-methods/chat-abort-exact-run.js";
import { prepareChatAbortSessionSnapshot } from "./server-methods/chat-aborted-partial.js";
import { injectGatewayAssistantMessage } from "./server-methods/chat-inject.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { captureGatewayScopeMatcher } from "./session-runtime-scope.js";
import {
  stopWorkerProcessesStartedBy,
  type AccessLossSelector,
  type RunningWorkerProcess,
} from "./worker-environments/stop-requester-processes.js";

const log = createSubsystemLogger("gateway/chat-abort");

export type OperatorStopResult = GatewayAccessGrantTerminationResult & {
  runningProcesses?: RunningWorkerProcess[];
};

type AccessLossStopReason = "access-removed" | "access-reduced";

type StoppedConversation = { chat: ChatRef; pin: TranscriptPin & { sessionId: string } };

type ScheduledWorkSelector = {
  stateIdentityKey: string;
  storeKey: string;
  scheduledJobs: readonly { id: string }[];
  reason: string;
};

type OperatorStopParams = AccessLossSelector & {
  session?: ChatRef & { sessionId: string };
  stopReason: AccessLossStopReason;
  lostWriteAccess?: (initiator: AdmittedRunOperatorAuthority) => boolean;
  lostWorkerWriteAccess?: (facts: SessionWriteStartFacts) => boolean;
};

export function stopWorkStartedBy(selector: ScheduledWorkSelector): { stopRequested: number };
export function stopWorkStartedBy(
  context: GatewayRequestContext,
  params: OperatorStopParams,
): Promise<OperatorStopResult>;
export function stopWorkStartedBy(
  ...args: [ScheduledWorkSelector] | [GatewayRequestContext, OperatorStopParams]
) {
  if (args.length === 1) {
    const [selector] = args;
    let stopRequested = 0;
    for (const { id } of selector.scheduledJobs) {
      if (requestActiveCronJobCancellation(id, selector.reason, selector)) {
        stopRequested++;
      }
    }
    return { stopRequested };
  }
  return stopOperatorWork(...args);
}

export async function stopAutomationsFor(profileId: string): Promise<void> {
  const runIds = requestActiveCronJobCancellationsFor(profileId, AUTOMATION_ROLE_LOWERED_TEXT);
  const commands = captureExecRequestCancellation(
    {},
    ({ runId }) => runId !== undefined && runIds.has(runId),
    { includeIndependentServices: true },
  );
  commands.cancel(undefined, createChatAbortSignalReason("access-reduced", "authority-revoked"));
  await commands.settle().catch((error: unknown) => {
    log.warn(
      `Could not confirm that automation commands stopped after a role change: ${formatErrorMessage(error)}`,
    );
  });
}

async function stopOperatorWork(
  context: GatewayRequestContext,
  params: OperatorStopParams,
): Promise<OperatorStopResult> {
  const { session: selectedSession } = params;
  const startedBy = (
    identity: { sessionKey?: string; agentId?: string; sessionId?: string; storePath?: string },
    initiator?: AdmittedRunOperatorAuthority,
  ) =>
    ("openclawIdLineage" in params
      ? Boolean(
          initiator?.openclawIdPrincipal?.authority &&
          sameScheduleLineage(params.openclawIdLineage, initiator.openclawIdPrincipal.authority),
        )
      : "openclawIdPeerKeys" in params
        ? params.openclawIdPeerKeys.has(initiator?.openclawIdPrincipal?.peerKey ?? "")
        : matchesOperatorStartedWork(params, initiator)) &&
    (!params.lostWriteAccess || Boolean(initiator && params.lostWriteAccess(initiator))) &&
    (selectedSession === undefined || matchesSessionTranscriptAddress(identity, selectedSession));
  const matchesGateway = captureGatewayScopeMatcher(context.resolveGatewayContext);
  const registered = listRpcSourceEntries();
  const registeredInputs = new Set(registered.map(([, entry]) => entry.input));
  const owned = registered.filter(
    ([, entry]) =>
      matchesGateway(entry.input) &&
      startedBy(getRpcSourceIdentity(entry), entry.adapter.initiatingPersonalOperator),
  );
  const canWait = (entry: RpcSourceRef) =>
    isEnqueuedRpcSource(entry) || entry.input.injection !== undefined;
  const runs = owned.filter(([, entry]) => !canWait(entry));
  for (const [, entry] of owned) {
    if (canWait(entry)) {
      if (entry.input.injection) {
        entry.input.injection.withdrawal.abort();
      } else {
        entry.input.steer = undefined;
        entry.input.steerNow = undefined;
      }
    }
  }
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
  context.sessionActivitySummaries?.stopMatching(startedBy);
  commands.cancel(undefined, createChatAbortSignalReason(params.stopReason, "authority-revoked"));
  const settlementFailures: unknown[] = [];
  // Started before waiting for anything else, so one stuck command can't keep the others running.
  const restoredStop =
    "openclawIdPeerKeys" in params
      ? stopRestoredExecServices(
          (source) =>
            source.kind === "gateway" &&
            params.openclawIdPeerKeys.has(source.snapshot.openclawIdPrincipal?.peerKey ?? ""),
        ).catch((error: unknown) => {
          settlementFailures.push(error);
          context.logGateway.warn(
            `Commands stopped after access loss: ${formatErrorMessage(error)}`,
          );
        })
      : undefined;
  const stopped = await Promise.all(
    [
      ...runs.map(([runId, active]) => ({ runId, active, rpc: true })),
      ...direct.map((active) => ({ runId: active.input.instance.id, active, rpc: false })),
    ].map(({ runId, active, rpc }) =>
      stopRun(context, runId, active, params.stopReason, rpc).catch((error: unknown) => {
        settlementFailures.push(error);
        context.logGateway.warn(
          `Could not stop run ${runId} after access loss: ${formatErrorMessage(error)}`,
        );
        return undefined;
      }),
    ),
  );
  await commands.settle().catch((error: unknown) => {
    settlementFailures.push(error);
    context.logGateway.warn(`Commands stopped after access loss: ${formatErrorMessage(error)}`);
  });
  await restoredStop;
  // Cloud workers record who started a command, not which device, so a device's commands stay there.
  const workerResult: Awaited<ReturnType<typeof stopWorkerProcessesStartedBy>> =
    "openclawIdPeerKeys" in params
      ? { unconfirmed: false, workerIds: [] }
      : await stopWorkerProcessesStartedBy(context, params).catch((error: unknown) => {
          settlementFailures.push(error);
          context.logGateway.warn(
            `Worker commands stopped after access loss: ${formatErrorMessage(error)}`,
          );
          return { unconfirmed: true, workerIds: [] };
        });
  const { workerIds, runningProcesses } = workerResult;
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
            message:
              "openclawIdPeerKeys" in params
                ? deviceRemovedStopText(count, name)
                : accessLossStopText(count, name),
            literal: true,
          },
          lease.assertCurrent,
        );
        if (!notice.ok) {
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
    ? {
        status: "unconfirmed",
        ...(workerIds.length ? { workerIds } : {}),
        ...(runningProcesses ? { runningProcesses } : {}),
      }
    : { status: "stopped" };
}

async function stopRun(
  context: GatewayRequestContext,
  runId: string,
  active: RpcSourceRef,
  stopReason: AccessLossStopReason,
  rpc: boolean,
) {
  const { sessionKey, agentId, sessionId, storePath } = getRpcSourceIdentity(active);
  const cfg = context.getRuntimeConfig();
  const snapshot = prepareChatAbortSessionSnapshot({ cfg, key: sessionKey, agentId });
  trackSessionControllerSourceWork(active.input, snapshot);
  const directStop = rpc ? undefined : await stopDirectSource(context, active, stopReason);
  const { aborted, descendants, failure } =
    directStop ??
    (await stopExactClientRun({
      ops: createChatAbortOps(context),
      cfg,
      runId,
      active,
      stopReason,
      diagnosticReason: "authority-revoked",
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

async function stopDirectSource(
  context: GatewayRequestContext,
  active: RpcSourceRef,
  stopReason: AccessLossStopReason,
) {
  const operation = active.input.claim?.operation;
  const runIds = operation ? [...(getOperationBackendRunIds(operation) ?? [])] : [];
  const { sessionKey, sessionId, agentId } = getRpcSourceIdentity(active);
  let aborted = false;
  const result = await stopSession({
    source: "mutation",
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
