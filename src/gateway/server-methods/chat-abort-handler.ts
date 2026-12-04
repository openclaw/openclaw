import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  validateChatAbortParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { captureExecRequestCancellation } from "../../agents/bash-process-control.js";
import { resolveActiveEmbeddedRunOwnerByRunId } from "../../agents/embedded-agent-runner/runs.js";
import { abortControlledSubagents } from "../../agents/subagents/cancel-descendants.js";
import { discardSessionPendingInput } from "../../config/sessions/session-pending-input-withdrawal.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { getSessionControllerSourceIdentity } from "../../sessions/session-controller.identity.js";
import {
  holdSessionControllerSourceWithdrawal,
  type SessionControllerInput,
} from "../../sessions/session-controller.mailbox.js";
import {
  listRpcSourceEntries,
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  getReservedRpcSourceInput,
  isRpcSourceQueued,
  isRpcSourceRegistered,
} from "../../sessions/session-controller.rpc-sources.js";
import { findSessionControllerEntries } from "../../sessions/session-controller.state.js";
import {
  cancelCapturedSessionControllerSource,
  captureSessionControllerStop,
  stopSession,
} from "../../sessions/session-controller.stop.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { resolveStateContentionPresentation } from "../../sessions/session-run-error-presentation.js";
import { notifySessionRunStopped } from "../../sessions/session-run-stopped.js";
import {
  waitForChatAbortAcknowledgment,
  waitForChatAbortTerminalPersistence,
} from "../chat-abort-lifecycle-internal.js";
import { captureWorkerInferenceForSession, createChatAbortOps } from "../chat-abort-ops.js";
import { createChatAbortSignalReason } from "../chat-abort.js";
import { formatStopRequest } from "../control-plane-audit.js";
import {
  resolveRequestedSessionAgentId,
  tryResolveSessionCompatibilityOwnerAgentId,
} from "../session-request-agent.js";
import { captureGatewayScopeMatcher } from "../session-runtime-scope.js";
import { resolveSessionStoreKey } from "../session-utils.js";
import { getWorkerInferenceSessionControl } from "../worker-environments/inference-control-internal.js";
import {
  bindChatAbortManagedSession,
  canRequesterAbortChatRun,
  captureChatAbortAuthority,
  getChatRunAbortAuthority,
  inputStartedBy,
  resolveChatAbortSessionRestriction,
  type ChatRunAbortAuthority,
} from "./chat-abort-authorization.js";
import { descendantAbortError } from "./chat-abort-descendants.js";
import * as exactRun from "./chat-abort-exact-run.js";
import { abortChatRunsForSessionKeyWithPartials } from "./chat-abort-runtime.js";
import type { ChatAbortLifecycle } from "./chat-abort-runtime.types.js";
import { prepareChatAbortSessionSnapshot } from "./chat-aborted-partial.js";
import { stopEmbeddedSessionRun } from "./embedded-run-stop.js";
import { respondError } from "./response.js";
import { createSessionAbortPersistence } from "./session-abort-persistence.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { resolveSessionKeyAgentId } from "./sessions-abort-target.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { assertValidParams } from "./validation.js";

export async function handleChatAbortRequestWithLifecycle(
  options: GatewayRequestHandlerOptions,
  lifecycle: ChatAbortLifecycle = {},
): Promise<void> {
  const { params, respond, context, sessionMutationAuthorization } = options;
  const { requester, assertRequesterCurrent, narrow } = captureChatAbortAuthority(options);
  const assertCurrent = () => {
    assertRequesterCurrent();
    sessionMutationAuthorization?.assertCurrent();
    requester.sessionAuthority?.assertCurrent();
    requester.personalAuthority?.assertCurrent();
  };
  if (!assertValidParams(params, validateChatAbortParams, "chat.abort", respond)) {
    return;
  }
  const {
    sessionKey: rawSessionKey,
    sessionId: requestedSessionId,
    runId,
    preserveSideRuns,
    discardPendingInput,
  } = params;
  const agentIdOverride = normalizeOptionalString(params.agentId);
  const abortCfg = context.getRuntimeConfig();
  const parsedAbortSessionKey = parseAgentSessionKey(rawSessionKey);
  const compatibilityDefaultAgentId = tryResolveSessionCompatibilityOwnerAgentId(
    abortCfg,
    rawSessionKey,
  );
  const bareSessionAgentResolution = !parsedAbortSessionKey
    ? resolveRequestedSessionAgentId(abortCfg, rawSessionKey, agentIdOverride)
    : undefined;
  if (bareSessionAgentResolution && !bareSessionAgentResolution.ok) {
    respond(false, undefined, bareSessionAgentResolution.error);
    return;
  }
  const abortAgentId = parsedAbortSessionKey
    ? (agentIdOverride ?? normalizeAgentId(parsedAbortSessionKey.agentId))
    : bareSessionAgentResolution?.agentId;
  if (!abortAgentId) {
    respondError(
      respond,
      ErrorCodes.INVALID_REQUEST,
      rawSessionKey.trim().toLowerCase() === "global"
        ? "agentId is required for global chat.abort when no compatibility owner exists"
        : "agentId is required for unscoped chat.abort when no compatibility owner exists",
    );
    return;
  }
  if (
    agentIdOverride &&
    parsedAbortSessionKey &&
    normalizeAgentId(parsedAbortSessionKey.agentId) !== normalizeAgentId(agentIdOverride)
  ) {
    respondError(
      respond,
      ErrorCodes.INVALID_REQUEST,
      `agentId "${agentIdOverride}" does not match session key "${rawSessionKey}"`,
    );
    return;
  }
  const canonicalAbortSessionKey = resolveSessionStoreKey({
    cfg: abortCfg,
    sessionKey: rawSessionKey,
    storeAgentId: abortAgentId,
  });
  const restriction = resolveChatAbortSessionRestriction({
    requestedSessionId,
    runId,
    discardPendingInput,
    narrow,
    admittedTarget: sessionMutationAuthorization?.admittedTarget,
    sessionKey: canonicalAbortSessionKey,
    agentId: normalizeAgentId(abortAgentId),
  });
  if (!restriction.ok) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, restriction.message);
    return;
  }
  const { requiredSessionId } = restriction;
  const ops = createChatAbortOps(context);

  const prepareAbortSession = (key = canonicalAbortSessionKey, agentId = abortAgentId) =>
    prepareChatAbortSessionSnapshot({
      excludeInternalEffects: true,
      cfg: abortCfg,
      key,
      agentId,
    });
  const stopHookContext = lifecycle.hookContext ?? {
    sessionKey: canonicalAbortSessionKey,
    sessionId: requiredSessionId,
    commandSource: "gateway:chat.abort",
    senderId: requester.deviceId ?? requester.connId,
  };
  if (!runId) {
    const res = await abortChatRunsForSessionKeyWithPartials(
      {
        context,
        ops,
        sessionKey: canonicalAbortSessionKey,
        sessionKeyAliases: canonicalAbortSessionKey === rawSessionKey ? undefined : [rawSessionKey],
        agentId: abortAgentId,
        sessionId: requiredSessionId,
        requiredSessionId,
        defaultAgentId: compatibilityDefaultAgentId,
        stopReason: "rpc",
        diagnosticReason: params.userInitiated ? "user-stop" : "rpc",
        stopSource: "client-session",
        hookContext: stopHookContext,
        requester,
        assertCurrent,
        preserveSideRuns,
        cascadeDescendants: lifecycle.cascadeDescendants,
        keepQueued: lifecycle.keepQueued,
        // Plain chat.abort is the user-facing Stop. Queued-input discard and maintenance
        // aborts stay unmarked; the exact-run branch bridges its accepted Stop separately.
        announceRunStopped: true,
        yieldedRequesterRunId: lifecycle.yieldedRequesterRunId,
      },
      prepareAbortSession,
    );
    if (res.unauthorized) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "unauthorized");
      return;
    }
    if (res.descendants?.killed || res.descendants?.continuationRetired) {
      lifecycle.onDescendantsCancelled?.(res.descendants);
    }
    const error = res.error ?? descendantAbortError(res.descendants, "Session");
    if (error) {
      respond(false, undefined, error);
      return;
    }
    respond(true, {
      ok: true,
      aborted: res.aborted,
      runIds: res.runIds,
    });
    return;
  }
  // Hold the exact request-time source across fallible metadata preparation.
  const resolveGatewayContext = context.resolveGatewayContext;
  const matchesGateway = captureGatewayScopeMatcher(resolveGatewayContext);
  const capturedSources = listRpcSourceEntries().filter(
    ([id, entry]) => id === runId && matchesGateway(entry.input),
  );
  const reservedCandidate = getReservedRpcSourceInput(runId, { resolveGatewayContext });
  if (
    !discardPendingInput &&
    reservedCandidate &&
    !reservedCandidate.target &&
    reservedCandidate.sourceAdapter?.preparation
  ) {
    const adapter = reservedCandidate.sourceAdapter;
    const knownAgentId = adapter.preparation?.agentId;
    const rejection =
      requiredSessionId !== undefined
        ? "runId does not match session incarnation"
        : knownAgentId && normalizeAgentId(knownAgentId) !== normalizeAgentId(abortAgentId)
          ? "runId does not match agentId"
          : !canRequesterAbortChatRun({ requester: adapter.requester }, requester, {
                requireOwnerMatch: true,
              })
            ? "unauthorized"
            : undefined;
    if (rejection) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, rejection);
      return;
    }
    // Routing has no physical session yet. Cancel only this captured source, never
    // descendants, workers, or command hooks selected by the caller's placeholder key.
    const stopped = cancelCapturedSessionControllerSource(
      captureSessionControllerStop({ inputs: [reservedCandidate] }),
      {
        assertCurrent,
        reason: createChatAbortSignalReason("rpc", params.userInitiated ? "user-stop" : "rpc"),
        cause: params.userInitiated ? "user-stop" : "rpc",
      },
    );
    const failure = stopped.failures[0];
    if (failure) {
      throw failure.error;
    }
    const aborted = stopped.abortedInputs.includes(reservedCandidate);
    respond(true, { ok: true, aborted, runIds: aborted ? [runId] : [] });
    return;
  }
  const commands = captureExecRequestCancellation({
    runId,
    sessionKey: canonicalAbortSessionKey,
    sessionId: requiredSessionId,
    agentId: abortAgentId,
  });
  const abortSession = await prepareAbortSession();
  const abortSessionEntry = abortSession.ok ? abortSession.value.entry : undefined;
  const runRequester = bindChatAbortManagedSession(requester, abortSession);
  if (requestedSessionId) {
    if (!abortSession.ok) {
      throw abortSession.error;
    }
    if (abortSessionEntry?.sessionId !== requestedSessionId) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "session incarnation changed");
      return;
    }
  }
  const capturedStores = new Set(
    [...capturedSources.map(([, entry]) => entry.input), reservedCandidate].flatMap((input) =>
      input?.target ? [input.target.storeScope] : [],
    ),
  );
  // Fallible transcript metadata cannot discard one exact captured physical owner.
  const storePath = abortSession.ok
    ? abortSession.value.storePath
    : capturedStores.size === 1
      ? capturedStores.values().next().value
      : undefined;
  // The chat this request was admitted for selects its work; a run in another chat is not this Stop's.
  const chatOwners = new Set(
    storePath
      ? findSessionControllerEntries(
          canonicalAbortSessionKey,
          captureSessionTarget({
            storeScope: storePath,
            sessionKey: canonicalAbortSessionKey,
            aliases: [rawSessionKey],
            agentId: abortAgentId,
          }),
        )
      : [],
  );
  // Runs the command Stop sequence when no exact run source was captured.
  const stopWithoutCapturedRun = (reason?: string, afterParent?: () => void) =>
    stopSession({
      source: "client-run",
      capture: captureSessionControllerStop({}),
      assertCurrent,
      reason,
      hookContext: stopHookContext,
      afterParent,
    }).completed;
  const authorizeRunTarget = (target: ChatRunAbortAuthority): boolean => {
    if (canRequesterAbortChatRun(target, runRequester)) {
      return true;
    }
    respondError(respond, ErrorCodes.INVALID_REQUEST, "unauthorized");
    return false;
  };

  // Capture the exact input once; an await must never select a successor by run ID.
  const targetMatches = capturedSources.flatMap(([, entry]) =>
    chatOwners.has(entry.input.mailbox.owner) ? [entry] : [],
  );
  // A run outside the requested chat is still its owner's (or an administrator's) to stop by
  // exact runId, e.g. a client holding a stale key; nobody else selects it from this chat.
  const ownsElsewhere = (authority: ChatRunAbortAuthority) =>
    !narrow &&
    !discardPendingInput &&
    requiredSessionId === undefined &&
    canRequesterAbortChatRun(authority, requester, { requireOwnerMatch: true });
  const elsewhere =
    targetMatches.length === 0 && capturedSources.length === 1 ? capturedSources[0]![1] : undefined;
  const active =
    targetMatches.length === 1
      ? targetMatches[0]
      : elsewhere && ownsElsewhere(getChatRunAbortAuthority(elsewhere))
        ? elsewhere
        : undefined;
  const reserved =
    !active &&
    reservedCandidate &&
    (chatOwners.has(reservedCandidate.mailbox.owner) ||
      (reservedCandidate.target !== undefined &&
        ownsElsewhere({
          requester: reservedCandidate.sourceAdapter?.requester,
          initiatingPersonalOperator: inputStartedBy(reservedCandidate),
        })))
      ? reservedCandidate
      : undefined;
  const activeIdentity = active
    ? getRpcSourceIdentity(active)
    : reserved
      ? getSessionControllerSourceIdentity(reserved)
      : undefined;
  const workerTarget = getWorkerInferenceSessionControl(
    context.workerEnvironmentService,
  )?.resolveSessionTargetForRunId(runId);
  const embeddedRun = resolveActiveEmbeddedRunOwnerByRunId(runId);
  // The caller's physical-session fence (explicit protocol `sessionId`, or the incarnation a
  // session-scoped caller was admitted for) covers the selected run.
  if (
    requiredSessionId !== undefined &&
    [activeIdentity?.sessionId, workerTarget?.sessionId, embeddedRun?.sessionId].some(
      (selectedSessionId) =>
        selectedSessionId !== undefined && selectedSessionId !== requiredSessionId,
    )
  ) {
    respondError(respond, ErrorCodes.INVALID_REQUEST, "runId does not match session incarnation");
    return;
  }

  const workerCancellation = captureWorkerInferenceForSession({
    context,
    sessionId: activeIdentity?.sessionId ?? workerTarget?.sessionId ?? abortSessionEntry?.sessionId,
    runId,
  });
  let inputWithdrawn = false;
  if (discardPendingInput) {
    if (active && !authorizeRunTarget(getChatRunAbortAuthority(active))) {
      return;
    }
    if (
      !active ||
      !isRpcSourceQueued(active) ||
      active.input.phase === "injecting" ||
      active.input.claim ||
      active.input.retirementRequested
    ) {
      respond(true, { ok: true, aborted: false, runIds: [] });
      return;
    }
    const withdrawalScope = getRpcSourceIdentity(active);
    const withdrawalTarget = active.input.target;
    const captured = {
      ...withdrawalScope,
      agentId: withdrawalScope.agentId ?? abortAgentId,
    };
    const hold = holdSessionControllerSourceWithdrawal(active.input);
    try {
      if (!abortSession.ok) {
        throw abortSession.error;
      }
      inputWithdrawn = await discardSessionPendingInput(
        { ...captured, storePath: abortSession.value.storePath },
        runId,
        () => {
          assertCurrent();
          // The write retains this source and physical owner across each awaited phase.
          if (
            !isRpcSourceRegistered(active) ||
            !isRpcSourceQueued(active) ||
            !withdrawalTarget ||
            active.input.target !== withdrawalTarget
          ) {
            throw new Error("Run changed before input removal; refresh and retry.");
          }
        },
      );
      if (inputWithdrawn) {
        active.adapter.abortStopReason ??= "rpc";
        active.adapter.abortDiagnosticReason ??= params.userInitiated ? "user-stop" : "rpc";
        inputWithdrawn = hold.commit("rpc");
        if (inputWithdrawn) {
          emitSessionsChanged(
            context,
            { ...captured, reason: "agent.input.settled" },
            { accessChanged: false },
          );
        }
      }
    } finally {
      hold();
    }
    respond(true, { ok: true, aborted: inputWithdrawn, runIds: inputWithdrawn ? [runId] : [] });
    return;
  }
  const workerRunIds = new Set<string>();
  let workerSettlement: Promise<string[]> | undefined;
  const cancelWorker = () => {
    if (!requester.isAdmin || !workerCancellation?.runIds.length) {
      return;
    }
    assertCurrent();
    const settlement = workerCancellation.cancel({
      assertCurrent,
      onCancelled: (id) => {
        workerRunIds.add(id);
        lifecycle.onExactRunAborted?.(id);
      },
    });
    workerSettlement = settlement;
    void settlement.catch(() => undefined);
  };
  // Stop reports what it stopped: never aborted:true with an empty run list.
  const respondWithWorkerRuns = async (localRunIds: string[]): Promise<void> => {
    await workerSettlement;
    const runIds = new Set([...localRunIds, ...workerRunIds]);
    if (!abortSession.ok) {
      throw abortSession.error;
    }
    respond(true, { ok: true, aborted: runIds.size > 0, runIds: [...runIds] });
  };
  const respondRunStop = async (
    descendants: Parameters<typeof descendantAbortError>[0],
    stopped: boolean | undefined,
  ): Promise<void> => {
    const error = descendantAbortError(descendants, "Parent run");
    return error
      ? respond(false, undefined, error)
      : await respondWithWorkerRuns(stopped ? [runId] : []);
  };
  // A run owned elsewhere fences its descendants with its own chat's lifecycle revision.
  const runSessionEntry = async (input: SessionControllerInput) => {
    if (chatOwners.has(input.mailbox.owner)) {
      return abortSessionEntry;
    }
    const identity = getSessionControllerSourceIdentity(input);
    const session = await prepareAbortSession(
      identity.sessionKey,
      identity.agentId ?? abortAgentId,
    );
    return session.ok ? session.value.entry : undefined;
  };
  if (!active) {
    if (reserved && activeIdentity) {
      if (
        !authorizeRunTarget({
          requester: reserved.sourceAdapter?.requester,
          initiatingPersonalOperator: inputStartedBy(reserved),
        })
      ) {
        return;
      }
      const selectedEntry = await runSessionEntry(reserved);
      let aborted = false;
      let descendants: Awaited<ReturnType<typeof abortControlledSubagents>> | undefined;
      const stopped = stopSession({
        source: "client-run",
        capture: captureSessionControllerStop({ inputs: [reserved] }),
        assertCurrent,
        reason: createChatAbortSignalReason("rpc", params.userInitiated ? "user-stop" : "rpc"),
        hookContext: {
          ...stopHookContext,
          sessionKey: activeIdentity.sessionKey,
          sessionId: activeIdentity.sessionId,
        },
        afterParent: cancelWorker,
        onInputCancelPrepared: (input) => {
          if (input === reserved) {
            notifySessionRunStopped({
              source: "client-run",
              sessions: [
                {
                  agentId: activeIdentity.agentId ?? abortAgentId,
                  sessionKey: activeIdentity.sessionKey,
                },
              ],
              runIds: [runId],
            });
          }
        },
        onCancelled: (target) => {
          if (target === reserved) {
            aborted = true;
          }
        },
        stopChildren: async (applyParentStop) => {
          // The settle producer can still own the registry operation needed for
          // descendant cleanup. Cancel its captured source before entering that owner.
          await applyParentStop();
          descendants = await abortControlledSubagents({
            cfg: abortCfg,
            sessionKey: activeIdentity.sessionKey,
            agentId: activeIdentity.agentId,
            requesterTurnRunId: runId,
            sessionId: activeIdentity.sessionId,
            lifecycleRevision:
              selectedEntry?.sessionId === activeIdentity.sessionId
                ? selectedEntry.lifecycleRevision
                : undefined,
            assertCurrent,
            stopSource: "client-run",
          });
          return {
            stopped: descendants?.killed ?? 0,
            failed: descendants?.status === "error" ? descendants.failed : 0,
          };
        },
      });
      await stopped.completed;
      await respondRunStop(descendants, aborted);
      return;
    }
    // This agent's run without an RPC chat source (restart resume, cron, goal, HTTP) stops through
    // its session-controller owner, authorized like a session Stop (creator, admin, session authority).
    const embeddedAgentId =
      embeddedRun?.agentId ?? resolveSessionKeyAgentId(embeddedRun?.sessionKey, abortCfg);
    if (
      embeddedRun &&
      embeddedAgentId !== undefined &&
      normalizeAgentId(embeddedAgentId) === normalizeAgentId(abortAgentId) &&
      (embeddedRun.sessionKey === canonicalAbortSessionKey ||
        embeddedRun.sessionKey === rawSessionKey)
    ) {
      if (!authorizeRunTarget({})) {
        return;
      }
      const { aborted, descendants } = await stopEmbeddedSessionRun({
        embeddedRun,
        cfg: abortCfg,
        fallbackSessionKey: canonicalAbortSessionKey,
        agentId: abortAgentId,
        assertCurrent,
        hookContext: stopHookContext,
        afterParent: cancelWorker,
        persist: createSessionAbortPersistence({
          sessionKey: canonicalAbortSessionKey,
          agentId: abortAgentId,
          lifecycleRevision: abortSessionEntry?.lifecycleRevision,
          lifecycleGeneration: getAgentEventLifecycleGeneration(),
          startedAt: abortSessionEntry?.startedAt,
        }),
      });
      if (aborted) {
        lifecycle.onExactRunAborted?.(runId);
        emitSessionsChanged(context, {
          sessionKey: canonicalAbortSessionKey,
          agentId: abortAgentId,
          reason: "abort",
        });
      }
      await respondRunStop(descendants, aborted);
      return;
    }
    if (commands.owners.length > 0) {
      for (const owner of commands.owners) {
        const { identity } = owner;
        const target = {
          ...identity,
          requester: {
            connectionId: identity.ownerConnId,
            deviceId: identity.ownerDeviceId,
          },
        };
        if (
          !identity.sessionKey ||
          !identity.sessionId ||
          !canRequesterAbortChatRun(target, requester, { requireOwnerMatch: true })
        ) {
          respondError(respond, ErrorCodes.INVALID_REQUEST, "unauthorized");
          return;
        }
      }
      const descendants = await abortControlledSubagents({
        cfg: abortCfg,
        sessionKey: canonicalAbortSessionKey,
        agentId: abortAgentId,
        sessionId: abortSessionEntry?.sessionId,
        requesterTurnRunId: runId,
        lifecycleRevision: abortSessionEntry?.lifecycleRevision,
        execCancellation: commands,
        assertCurrent,
        onStopAccepted: () => {
          if (commands.owners.some((owner) => !owner.signal.aborted)) {
            notifySessionRunStopped({
              source: "client-run",
              sessions: [{ agentId: abortAgentId, sessionKey: canonicalAbortSessionKey }],
              runIds: [runId],
            });
          }
        },
        beforeKill: async () => {
          assertCurrent();
          if (getRpcSourceForGateway(runId, resolveGatewayContext)) {
            throw new Error("Run changed before cancellation; retry Stop.");
          }
          await stopWithoutCapturedRun("rpc", cancelWorker);
          return true;
        },
        stopSource: "client-run",
      });
      // Only this run's background commands were left; name the run they belonged to.
      await respondRunStop(descendants, descendants?.execAborted);
      return;
    }
    if (!workerCancellation?.runIds.length) {
      if (!abortSession.ok) {
        throw abortSession.error;
      }
      await stopWithoutCapturedRun();
      respond(true, { ok: true, aborted: false, runIds: [] });
      return;
    }
    if (!requester.isAdmin) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "unauthorized");
      return;
    }
    cancelWorker();
    await stopWithoutCapturedRun("rpc");
    await respondWithWorkerRuns([]);
    return;
  }
  if (!authorizeRunTarget(getChatRunAbortAuthority(active))) {
    return;
  }
  const { sessionKey, sessionId, agentId } = getRpcSourceIdentity(active);
  assertCurrent();
  const selectedEntry = await runSessionEntry(active.input);
  const { aborted, descendants, failure } = await exactRun.stopExactClientRun({
    ops,
    cfg: abortCfg,
    runId,
    active,
    diagnosticReason: params.userInitiated ? "user-stop" : "rpc",
    lifecycleRevision:
      selectedEntry?.sessionId === sessionId ? selectedEntry.lifecycleRevision : undefined,
    assertCurrent,
    hookContext: stopHookContext,
    afterParent: cancelWorker,
    // Control UI and native chat clients Stop ordinary local runs with an exact runId; that
    // accepted Stop is announced exactly like a session Stop.
    stoppedSession: { agentId: agentId ?? abortAgentId, sessionKey },
    notifyStoppedSubagents: true,
    onAborted: () => lifecycle.onExactRunAborted?.(runId),
  });
  const descendantError = descendantAbortError(descendants, "Parent run");
  const errors: unknown[] = failure ? [failure.error] : [];
  // A later child fence can reject after the parent committed its cancellation. Its
  // terminal write still settles; the producer saves the partial itself.
  if (aborted) {
    try {
      await waitForChatAbortAcknowledgment(
        waitForChatAbortTerminalPersistence(active).catch((error: unknown) => {
          errors.push(error);
        }),
      );
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) {
    if (descendantError) {
      // A pending producer retains custody, but must not hide an already-known child failure.
      respond(false, undefined, {
        ...descendantError,
        message: [descendantError.message, ...errors.map(formatErrorMessage)].join(" "),
      });
      return;
    }
    throw errors.length === 1
      ? errors[0]
      : new AggregateError(errors, "Chat cancellation and persistence failed");
  }
  if (!abortSession.ok) {
    throw abortSession.error;
  }
  if (descendantError) {
    respond(false, undefined, descendantError);
    return;
  }
  await respondWithWorkerRuns(aborted ? [runId] : []);
}

export async function handleChatAbortRequest(options: GatewayRequestHandlerOptions): Promise<void> {
  if (validateChatAbortParams(options.params)) {
    options.context.logGateway.info(
      formatStopRequest("chat.abort", options.client, options.params),
    );
  }
  try {
    await handleChatAbortRequestWithLifecycle(options);
  } catch (error) {
    const contention = resolveStateContentionPresentation(error);
    if (!contention) {
      throw error;
    }
    // A session read can fail even though cancellation takes effect. Do not
    // replay Stop or claim it had no effect; preserve uncertainty at the RPC boundary.
    options.respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.UNAVAILABLE,
        "The server is busy. Check this turn's status before trying Stop again.\n\n" +
          "SQLite transaction admission remained busy. Stopping may already have taken effect.",
        { details: { errorKind: contention.errorKind } },
      ),
    );
  }
}
