import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import {
  hasNonEmptyString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  validateSessionsAbortParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { retireSessionMcpRuntime } from "../../agents/agent-bundle-mcp-manager-api.js";
import {
  resolveActiveEmbeddedRunOwner,
  resolveActiveEmbeddedRunOwnerByRunId,
} from "../../agents/embedded-agent-runner/runs.js";
import { captureDormantSubagentStop } from "../../agents/subagents/dormant-stop.js";
import { isConfiguredSessionStoreAgentId } from "../../config/sessions.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import {
  composeSessionSourceAssertion,
  sessionEntryCommitGuardOptions,
} from "../../config/sessions/session-source-authority.js";
import { isDiskFull } from "../../config/sessions/storage-wait.js";
import { resolveExistingAgentSessionStoreTargetsAsync } from "../../config/sessions/targets-runtime.js";
import {
  assertAgentRunLifecycleGenerationCurrent,
  getAgentEventLifecycleGeneration,
} from "../../infra/agent-events.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-error.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { chatRef } from "../../sessions/chat-ref.js";
import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  getRpcSourceStartedAt,
  getRpcSourceForGateway,
  isRpcSourceQueued,
  listRpcSourceEntries,
  listRpcSourceEntriesForTarget,
} from "../../sessions/session-controller.rpc-sources.js";
import { buildAbortedAgentPayload } from "../agent-turn/agent-dedupe.js";
import { captureAgentJobSession, setGatewayDedupeEntry } from "../agent-turn/agent-job.js";
import { waitForUserStopPersistence } from "../chat-abort-lifecycle-internal.js";
import { resolveChatRunOwnerAgentId } from "../chat-run-owner.js";
import { formatStopRequest } from "../control-plane-audit.js";
import { resolveSessionForRun } from "../server-session-key.js";
import {
  resolveRequestedSessionAgentId as resolveRequestedGlobalAgentId,
  tryResolveSessionCompatibilityOwnerAgentId,
} from "../session-request-agent.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { captureGatewayScopeMatcher } from "../session-runtime-scope.js";
import { resolveSessionStoreKey } from "../session-store-key.js";
import { withGatewaySessionEntry } from "../session-utils-store.js";
import { startSlowRequestDiagnostics } from "../slow-request-diagnostics.js";
import { getWorkerInferenceSessionControl } from "../worker-environments/inference-control-internal.js";
import { captureChatAbortAuthority } from "./chat-abort-authorization.js";
import { descendantAbortError } from "./chat-abort-descendants.js";
import { handleChatAbortRequestWithLifecycle } from "./chat-abort-handler.js";
import { abortDormantSubagentSession } from "./chat-abort-runtime.js";
import type { ChatAbortPhase } from "./chat-abort-runtime.types.js";
import { broadcastChatTerminal } from "./chat-broadcast.js";
import { stopEmbeddedSessionRun } from "./embedded-run-stop.js";
import { respondError } from "./response.js";
import { createSessionAbortPersistence } from "./session-abort-persistence.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { bindGatewayRequestHandlerMutationAuthority } from "./session-mutation-guards.js";
import {
  resolveAbortSessionKey,
  resolveScopedAbortKey,
  resolveSessionKeyAgentId,
  sessionKeyBelongsToAgent,
} from "./sessions-abort-target.js";
import { requireSessionKey } from "./sessions-shared.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

function sessionAbortResult(abortedRunId: string | null, aborted: boolean, queuePaused?: boolean) {
  return {
    ok: true,
    abortedRunId,
    status: aborted ? "aborted" : "no-active-run",
    ...(queuePaused === undefined ? {} : { queuePaused }),
  };
}

export const sessionAbortHandlers: GatewayRequestHandlers = {
  "sessions.abort": async (options) => {
    const { params, respond, context, client, sessionMutationAuthorization } = options;
    const { requester, assertRequesterCurrent, narrow } = captureChatAbortAuthority(options);
    if (!assertValidParams(params, validateSessionsAbortParams, "sessions.abort", respond)) {
      return;
    }
    if (params.pauseQueued && (params.clearQueued || (params.runId && !params.key))) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "pauseQueued needs a session key with runId and cannot be combined with clearQueued",
      );
      return;
    }
    using timing =
      context.logGateway &&
      startSlowRequestDiagnostics<
        | "preflight"
        | "loadSession"
        | "embeddedStop"
        | "dormant"
        | "lifecycle"
        | ChatAbortPhase
        | "settlePersistence"
        | "stoppedYields"
        | "response"
      >(context.logGateway, "slow session abort", "sessions.abort", "preflight");
    context.logGateway.info(formatStopRequest("sessions.abort", client, params));
    const cfg = context.getRuntimeConfig();
    const matchesGateway = captureGatewayScopeMatcher(context.resolveGatewayContext);
    const scopedSources = () =>
      listRpcSourceEntries().filter(([, ref]) => matchesGateway(ref.input));
    const sessionOf = (sessionKey = "", agentId = params.agentId) =>
      `${normalizeAgentId(agentId)} ${resolveSessionStoreKey({ cfg, sessionKey, storeAgentId: agentId })}`;
    const namedRun =
      params.pauseQueued && params.runId
        ? getRpcSourceForGateway(params.runId, context.resolveGatewayContext)
        : undefined;
    if (namedRun && isRpcSourceQueued(namedRun)) {
      respond(true, sessionAbortResult(null, false, false));
      return;
    }
    const namedIdentity = namedRun && getRpcSourceIdentity(namedRun);
    const stopsSessionOfRun =
      namedIdentity &&
      sessionOf(namedIdentity.sessionKey, params.agentId && namedIdentity.agentId) ===
        sessionOf(params.key);
    const p = stopsSessionOfRun ? { ...params, runId: undefined } : params;
    const requestedRunId = typeof p.runId === "string" ? p.runId : undefined;
    const requestedKey = normalizeOptionalString(p.key);
    const requestedParamAgentId = normalizeOptionalString(p.agentId);
    const workerRunTarget = requestedRunId
      ? getWorkerInferenceSessionControl(
          context.workerEnvironmentService,
        )?.resolveSessionTargetForRunId(requestedRunId)
      : undefined;
    const embeddedCandidate = requestedRunId
      ? resolveActiveEmbeddedRunOwnerByRunId(requestedRunId)
      : undefined;
    const embeddedRun = embeddedCandidate?.runId === requestedRunId ? embeddedCandidate : undefined;
    const embeddedRunSessionKey = embeddedRun?.sessionKey;
    const scopedRequestedKey = resolveScopedAbortKey({
      cfg,
      key: requestedKey,
      agentId: requestedParamAgentId,
    });
    if (requestedKey && requestedParamAgentId && !scopedRequestedKey) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "session key agent does not match agentId");
      return;
    }
    const requestedKeyAgentId = scopedRequestedKey
      ? resolveSessionKeyAgentId(scopedRequestedKey, cfg)
      : undefined;
    const inferredSources = requestedRunId
      ? scopedSources().filter(([runId]) => runId === requestedRunId)
      : [];
    const inferredActiveRun = inferredSources.length === 1 ? inferredSources[0]?.[1] : undefined;
    const inferredActiveRunIdentity = inferredActiveRun && getRpcSourceIdentity(inferredActiveRun);
    const inferredActiveRunSessionKey = inferredActiveRunIdentity?.sessionKey;
    const inferredActiveRunAgentId = normalizeOptionalString(inferredActiveRunIdentity?.agentId);
    let inferredRunAgentId =
      requestedParamAgentId ??
      inferredActiveRunAgentId ??
      requestedKeyAgentId ??
      workerRunTarget?.agentId ??
      resolveSessionKeyAgentId(inferredActiveRunSessionKey, cfg) ??
      resolveSessionKeyAgentId(embeddedRunSessionKey, cfg);
    if (requestedRunId && !inferredRunAgentId) {
      const runOwner = resolveRequestedGlobalAgentId(
        cfg,
        scopedRequestedKey ?? inferredActiveRunSessionKey ?? workerRunTarget?.sessionKey ?? "main",
      );
      if (!runOwner.ok) {
        respond(false, undefined, runOwner.error);
        return;
      }
      inferredRunAgentId = runOwner.agentId;
    }
    const requestedRunAgentId = requestedRunId
      ? inferredRunAgentId
        ? normalizeAgentId(inferredRunAgentId)
        : undefined
      : undefined;
    const scopedInferredActiveRunSessionKey =
      inferredActiveRunSessionKey &&
      (!requestedRunAgentId ||
        sessionKeyBelongsToAgent(inferredActiveRunSessionKey, requestedRunAgentId, cfg))
        ? inferredActiveRunSessionKey
        : undefined;
    const keyCandidate =
      scopedRequestedKey ??
      scopedInferredActiveRunSessionKey ??
      (requestedRunId
        ? resolveSessionForRun(requestedRunId, {
            agentId: requestedRunAgentId,
            projection: getSessionRowProjection(context),
          })?.sessionKey
        : undefined) ??
      workerRunTarget?.sessionKey ??
      embeddedRunSessionKey;
    if (!keyCandidate && requestedRunId) {
      respond(true, sessionAbortResult(null, false, params.pauseQueued && false));
      return;
    }
    const key = requireSessionKey(keyCandidate, respond);
    if (!key) {
      return;
    }
    const requestedGlobalAgent = resolveRequestedGlobalAgentId(
      cfg,
      key,
      requestedParamAgentId ?? (parseAgentSessionKey(key) ? undefined : requestedRunAgentId),
    );
    if (!requestedGlobalAgent.ok) {
      respond(false, undefined, requestedGlobalAgent.error);
      return;
    }
    const targetAgentId = requestedGlobalAgent.agentId;
    const configuredTarget = isConfiguredSessionStoreAgentId(cfg, targetAgentId);
    timing?.mark("loadSession");
    const existingTargets = configuredTarget
      ? []
      : await resolveExistingAgentSessionStoreTargetsAsync(cfg, targetAgentId);
    const stableTargetOwner = tryResolveSessionCompatibilityOwnerAgentId(cfg, key);
    const loadedSession =
      configuredTarget || existingTargets.length > 0
        ? await withGatewaySessionEntry(
            key,
            { agentId: targetAgentId, pointRead: configuredTarget ? true : undefined },
            (selected) => selected,
            cfg,
          )
        : undefined;
    const canonicalKey =
      loadedSession?.canonicalKey ??
      resolveSessionStoreKey({
        cfg,
        sessionKey: key,
        storeAgentId: targetAgentId,
      });
    const sessionEntry = loadedSession?.entry;
    const requestedKeyAliases =
      requestedKey &&
      requestedKey !== key &&
      (!requestedParamAgentId || sessionKeyBelongsToAgent(requestedKey, requestedParamAgentId, cfg))
        ? [requestedKey]
        : undefined;
    const inferredTarget = inferredActiveRun?.input.target;
    const activeRunTarget = loadedSession
      ? captureSessionTarget({
          storeScope: loadedSession.storePath,
          sessionKey: canonicalKey,
          aliases: [key, ...(requestedKeyAliases ?? [])],
          agentId: targetAgentId,
        })
      : inferredTarget &&
        captureSessionTarget({
          storeScope: inferredTarget.storeScope,
          sessionKey: inferredTarget.sessionKey,
          agentId: inferredTarget.agentId,
        });
    const targetSources = activeRunTarget
      ? listRpcSourceEntriesForTarget(activeRunTarget).filter(([, ref]) =>
          matchesGateway(ref.input),
        )
      : [];
    const exactSources = targetSources.filter(([runId]) => runId === requestedRunId);
    const activeRun = exactSources.length === 1 ? exactSources[0]?.[1] : undefined;
    const activeRunIdentity = activeRun && getRpcSourceIdentity(activeRun);
    const activeRunSessionKey = activeRunIdentity?.sessionKey;
    const activeRunAgentId = normalizeOptionalString(activeRunIdentity?.agentId);
    const scopedActiveRunSessionKey =
      activeRunSessionKey &&
      (!requestedRunAgentId ||
        sessionKeyBelongsToAgent(activeRunSessionKey, requestedRunAgentId, cfg))
        ? activeRunSessionKey
        : undefined;
    const hasExactActiveRun = requestedRunId
      ? (scopedActiveRunSessionKey === key &&
          resolveChatRunOwnerAgentId({
            agentId: activeRunAgentId,
            sessionKey: activeRunSessionKey,
            defaultAgentId: stableTargetOwner,
          }) === targetAgentId) ||
        (embeddedRun !== undefined &&
          resolveSessionKeyAgentId(embeddedRunSessionKey, cfg) === targetAgentId)
      : scopedSources().some(([, entry]) => {
          const identity = getRpcSourceIdentity(entry);
          return (
            entry.adapter.controlUiVisible !== false &&
            identity.sessionKey === key &&
            resolveChatRunOwnerAgentId({
              agentId: identity.agentId,
              sessionKey: identity.sessionKey,
              defaultAgentId: stableTargetOwner,
            }) === targetAgentId
          );
        });
    if (!configuredTarget && existingTargets.length === 0 && !hasExactActiveRun) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, `agent "${targetAgentId}" not found`);
      return;
    }
    const admittedTarget = sessionMutationAuthorization?.admittedTarget;
    if (
      narrow &&
      (!admittedTarget?.sessionId.trim() ||
        admittedTarget.sessionKey !== canonicalKey ||
        admittedTarget.agentId !== targetAgentId ||
        sessionEntry?.sessionId !== admittedTarget.sessionId)
    ) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "session target is unavailable");
      return;
    }
    const requiredSessionId = narrow ? admittedTarget?.sessionId : undefined;
    const embeddedRunMatchesSession = Boolean(
      embeddedRun &&
      resolveSessionKeyAgentId(embeddedRun.sessionKey, cfg) === targetAgentId &&
      (narrow
        ? embeddedRun.sessionId === requiredSessionId &&
          (embeddedRun.sessionKey === key || embeddedRun.sessionKey === canonicalKey)
        : embeddedRun.sessionKey === key ||
          embeddedRun.sessionKey === canonicalKey ||
          sessionEntry?.sessionId === embeddedRun.sessionId),
    );
    if (embeddedRun && !embeddedRunMatchesSession) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "runId does not match session");
      return;
    }
    const resolvedAbortSessionKey = resolveAbortSessionKey({
      sources: targetSources,
      requestedKey: key,
      activeRunSessionKey: narrow ? undefined : scopedActiveRunSessionKey,
      aliasKeys: requestedKeyAliases,
    });
    const abortSessionKey = canonicalKey === "global" ? "global" : resolvedAbortSessionKey;
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const lifecycleRevision = sessionEntry?.lifecycleRevision;
    const assertAbortCurrent = composeSessionSourceAssertion([
      assertRequesterCurrent,
      sessionMutationAuthorization?.assertCurrent,
      requester.sessionAuthority?.assertCurrent,
      requester.personalAuthority?.assertCurrent,
      () => assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration),
    ]);
    const persistSessionAbort = createSessionAbortPersistence({
      chatRunState: context.chatRunState,
      stopRequested: true,
      sessionKey: canonicalKey,
      agentId: targetAgentId,
      lifecycleRevision,
      lifecycleGeneration,
    });
    const stopHookContext = {
      sessionKey: canonicalKey,
      sessionEntry,
      sessionId: sessionEntry?.sessionId,
      commandSource: "gateway:sessions.abort",
      senderId: requester.deviceId ?? requester.connId,
    };
    if (
      embeddedRun &&
      !activeRun &&
      (!requestedRunId || !getRpcSourceForGateway(requestedRunId, context.resolveGatewayContext))
    ) {
      timing?.mark("embeddedStop");
      const { aborted, descendants } = await stopEmbeddedSessionRun({
        embeddedRun,
        cfg,
        fallbackSessionKey: canonicalKey,
        agentId: targetAgentId,
        lifecycleRevision:
          sessionEntry?.sessionId === embeddedRun.sessionId ? lifecycleRevision : undefined,
        assertCurrent: assertAbortCurrent,
        hookContext: stopHookContext,
        persist: (owner) => persistSessionAbort(owner),
      });
      const error = descendantAbortError(descendants, "Parent run");
      if (error) {
        respond(false, undefined, error);
      } else {
        respond(
          true,
          sessionAbortResult(aborted ? embeddedRun.runId : null, aborted, p.pauseQueued && false),
        );
      }
      if (aborted) {
        emitSessionsChanged(context, {
          sessionKey: canonicalKey,
          agentId: targetAgentId,
          reason: "abort",
        });
      }
      return;
    }
    const persistedSessionId = sessionEntry?.sessionId;
    const abortTarget = loadedSession
      ? captureSessionTarget({
          storeScope: loadedSession.storePath,
          sessionKey: canonicalKey,
          aliases: [key, abortSessionKey, ...(requestedKeyAliases ?? [])],
          agentId: targetAgentId,
          incarnation: persistedSessionId,
        })
      : activeRun?.input.target;
    const preAbortRuns = new Map(
      abortTarget
        ? listRpcSourceEntriesForTarget(abortTarget).filter(([, ref]) => matchesGateway(ref.input))
        : [],
    );
    const dedupeKeyForRun = (runId: string) =>
      `${preAbortRuns.get(runId)?.adapter.kind === "agent" ? "agent" : "chat"}:${runId}`;
    const preAbortDedupe = new Map(
      [...preAbortRuns.keys()].map((runId) => {
        const dedupeKey = dedupeKeyForRun(runId);
        return [dedupeKey, context.dedupe.get(dedupeKey)] as const;
      }),
    );
    const preAbortSessions = new Map(
      [...preAbortRuns].map(([runId, entry]) => [
        runId,
        captureAgentJobSession({
          ...getRpcSourceIdentity(entry),
          lifecycleGeneration: getRpcSourceLifecycleGeneration(entry),
        }),
      ]),
    );
    let abortedRunIds: string[] = [];
    let aborted = false;
    let chatAbortSucceeded = false;
    let failedResponse: Parameters<typeof respond> | undefined;
    let responseMeta: Record<string, unknown> | undefined;
    const capturedSessionEmbeddedRun = persistedSessionId
      ? resolveActiveEmbeddedRunOwner(persistedSessionId)
      : undefined;
    const sessionEmbeddedRun =
      !narrow ||
      (capturedSessionEmbeddedRun &&
        capturedSessionEmbeddedRun.sessionId === requiredSessionId &&
        (capturedSessionEmbeddedRun.sessionKey === key ||
          capturedSessionEmbeddedRun.sessionKey === canonicalKey))
        ? capturedSessionEmbeddedRun
        : undefined;
    const yieldedRunId =
      typeof sessionEntry?.lifecycleRunId === "string" ? sessionEntry.lifecycleRunId : undefined;
    const nativeYieldedCandidate =
      !requestedRunId &&
      yieldedRunId &&
      !preAbortRuns.has(yieldedRunId) &&
      sessionEntry?.status === undefined &&
      Number.isFinite(sessionEntry?.endedAt) &&
      sessionEntry?.pendingFinalDelivery === undefined &&
      sessionEntry
        ? {
            runId: yieldedRunId,
            sessionId: sessionEntry.sessionId,
            startedAtMs: sessionEntry.startedAt,
          }
        : undefined;
    const stoppedYields = new Map<string, { sessionId: string; lifecycleRevision?: string }>();
    const settleAbortPersistence = async (runIds: readonly string[], stopSucceeded: boolean) => {
      timing?.mark("settlePersistence");
      await Promise.all(
        runIds.flatMap((runId) => {
          const entry = preAbortRuns.get(runId);
          return entry ? [waitForUserStopPersistence(entry)] : [];
        }),
      );
      if (aborted && sessionEmbeddedRun && !preAbortRuns.has(sessionEmbeddedRun.runId)) {
        await waitForUserStopPersistence(persistSessionAbort(sessionEmbeddedRun));
      }
      if (
        stopSucceeded &&
        !requestedRunId &&
        persistedSessionId &&
        (p.clearQueued === true || canonicalKey === "global")
      ) {
        assertAbortCurrent();
        void retireSessionMcpRuntime({
          sessionId: persistedSessionId,
          reason: "session-stop",
          onError: (error) =>
            context.logGateway.warn(`session stop MCP cleanup failed: ${String(error)}`),
        });
      }
      if (loadedSession && stoppedYields.size) {
        timing?.mark("stoppedYields");
        const chat = chatRef({
          agentId: targetAgentId,
          storePath: loadedSession.storePath,
          sessionKey: canonicalKey,
        });
        for (const [runId, pin] of stoppedYields) {
          const saved = persistSessionAbort(
            { runId, sessionId: pin.sessionId },
            {
              chat,
              lifecycleRevision: pin.lifecycleRevision,
              publish: () =>
                broadcastChatTerminal({
                  context,
                  terminalEntry: undefined,
                  runId,
                  sessionKey: chat.sessionKey,
                  agentId: chat.agentId,
                  state: "aborted",
                  stopReason: "rpc",
                }),
            },
          );
          await waitForUserStopPersistence(saved);
        }
      }
    };
    let pausePersistence: Promise<boolean> | undefined;
    const pauseQueued =
      p.pauseQueued && !requestedRunId && loadedSession
        ? (queued: readonly SessionControllerInput[], senders?: readonly string[]) => {
            const queuePausedAt = Date.now();
            const held = queued.filter((input) => !input.paused);
            for (const input of held) {
              input.paused = true;
            }
            pausePersistence = patchSessionEntryCore(
              {
                agentId: targetAgentId,
                sessionKey: canonicalKey,
                storePath: loadedSession.storePath,
              },
              ({ queuePausedFor }) =>
                senders
                  ? {
                      queuePausedFor: {
                        ...queuePausedFor,
                        ...Object.fromEntries(senders.map((sender) => [sender, queuePausedAt])),
                      },
                    }
                  : { queuePausedAt },
              { preserveActivity: true, ...sessionEntryCommitGuardOptions(assertAbortCurrent) },
            ).then(
              () => true,
              (error: unknown) => {
                for (const input of held) {
                  input.paused = undefined;
                  input.mailbox.wake();
                }
                if (!isDiskFull(error) || hasSqliteWorkerOutcomeUnknown(error)) {
                  throw error;
                }
                return false;
              },
            );
            void pausePersistence.catch(() => {});
          }
        : undefined;
    const queuePolicy = {
      ...(!requestedRunId && p.clearQueued !== true ? { keepQueued: true as const } : {}),
      onStopAuthorized: pauseQueued,
    };
    const dormant = captureDormantSubagentStop({
      sessionKey: canonicalKey,
      agentId: targetAgentId,
      runId: requestedRunId,
    });
    if (dormant) {
      timing?.mark("dormant");
      const result = await abortDormantSubagentSession(
        {
          context,
          sessionKey: canonicalKey,
          sessionKeyAliases: [key, ...(requestedKeyAliases ?? [])],
          agentId: targetAgentId,
          sessionId: persistedSessionId,
          requiredSessionId,
          session: loadedSession ? { ok: true, value: loadedSession } : undefined,
          defaultAgentId: stableTargetOwner,
          runId: requestedRunId,
          stopReason: "rpc",
          diagnosticReason: p.userInitiated ? "user-stop" : "rpc",
          requester,
          stopSource: requestedRunId ? "client-run" : "client-session",
          ...queuePolicy,
          onSessionQueueClearApplied: options.onSessionQueueClearApplied,
          hookContext: stopHookContext,
          assertCurrent: assertAbortCurrent,
        },
        dormant,
      );
      await settleAbortPersistence(result.ok ? result.value.runIds : [], result.ok);
      const queuePaused = (await pausePersistence) ?? false;
      if (!result.ok) {
        respond(false, undefined, result.error);
      } else {
        respond(
          true,
          sessionAbortResult(
            result.value.runIds[0] ?? null,
            result.value.aborted,
            p.pauseQueued ? queuePaused : undefined,
          ),
          undefined,
          undefined,
        );
      }
      return;
    }
    timing?.mark("lifecycle");
    await handleChatAbortRequestWithLifecycle(
      bindGatewayRequestHandlerMutationAuthority(
        options,
        {
          ...options,
          params: {
            sessionKey: abortSessionKey,
            runId: requestedRunId,
            agentId: targetAgentId,
            ...(p.userInitiated ? { userInitiated: true } : {}),
          },
          respond: (ok, payload, error, meta) => {
            if (!ok) {
              failedResponse = [ok, payload, error, meta];
              return;
            }
            chatAbortSucceeded = true;
            responseMeta = meta;
            const result = asOptionalObjectRecord(payload);
            const runIds = Array.isArray(result?.runIds)
              ? result.runIds.filter(hasNonEmptyString)
              : [];
            const firstAbortedRunId = runIds[0] ?? null;
            abortedRunIds = runIds;
            aborted = firstAbortedRunId !== null || result?.aborted === true;
            const workerOnly = Boolean(workerRunTarget && !activeRun);
            const embeddedOnly = firstAbortedRunId !== null && !preAbortRuns.has(firstAbortedRunId);
            if (firstAbortedRunId && !workerOnly && !embeddedOnly) {
              const endedAt = Date.now();
              const abortedRun = preAbortRuns.get(firstAbortedRunId);
              const runKind = abortedRun?.adapter.kind;
              const dedupeKey = dedupeKeyForRun(firstAbortedRunId);
              if (context.dedupe.get(dedupeKey) !== preAbortDedupe.get(dedupeKey)) {
                return;
              }
              setGatewayDedupeEntry({
                dedupe: context.dedupe,
                key: dedupeKey,
                session: preAbortSessions.get(firstAbortedRunId),
                entry: {
                  ts: endedAt,
                  ok: true,
                  payload:
                    runKind === "agent" &&
                    abortedRun &&
                    getRpcSourceStartedAt(abortedRun) === undefined
                      ? {
                          ...buildAbortedAgentPayload(firstAbortedRunId, "rpc", {
                            agentId: targetAgentId,
                          }),
                          endedAt,
                        }
                      : {
                          status: "timeout",
                          runId: firstAbortedRunId,
                          agentId: targetAgentId,
                          stopReason: "rpc",
                          endedAt,
                        },
                },
              });
            }
          },
        },
        undefined,
      ),
      {
        ...(!requestedRunId ? { cascadeDescendants: true as const } : {}),
        ...queuePolicy,
        yieldedRequesterRunId: nativeYieldedCandidate?.runId,
        hookContext: stopHookContext,
        markPhase: (phase) => timing?.mark(phase),
        onDescendantsCancelled: (result) => {
          for (const fact of result.cancelledRequesters) {
            if (fact.agentId === targetAgentId && fact.sessionKey === canonicalKey) {
              stoppedYields.set(fact.requesterTurnRunId, fact);
            }
          }
        },
      },
    );
    await settleAbortPersistence(abortedRunIds, chatAbortSucceeded);
    const queuePaused = (await pausePersistence) ?? false;
    if (!chatAbortSucceeded) {
      if (failedResponse) {
        respond(...failedResponse);
      }
      return;
    }
    timing?.mark("response");
    respond(
      true,
      sessionAbortResult(
        abortedRunIds[0] ?? null,
        aborted,
        p.pauseQueued ? queuePaused : undefined,
      ),
      undefined,
      responseMeta,
    );
    if (aborted) {
      emitSessionsChanged(context, {
        sessionKey: canonicalKey,
        agentId: targetAgentId,
        reason: "abort",
      });
    }
  },
};
