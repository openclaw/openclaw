import { isMainThread } from "node:worker_threads";
import type { FollowupRun } from "../../auto-reply/reply/queue.js";
import { getRuntimeConfig } from "../../config/config.js";
import type { CapturedSessionEntryCurrentRead } from "../../config/sessions/session-entry-current.types.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../../config/sessions/session-sqlite-target-paths.js";
import {
  captureSessionTranscriptTargetBinding,
  type CapturedSessionTranscriptTargetBinding,
} from "../../config/sessions/transcript-target-binding.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { fenceScheduledGatewayContextResolver } from "../../gateway/scheduled-run-gateway-context.js";
import {
  createAbortError,
  isAbortError,
  racePromiseWithAbortSignal,
} from "../../infra/abort-signal.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  getSqliteDatabaseAdmissionSourceForPath,
  hasSqliteDatabaseSchemaAdmissionForIdentity,
} from "../../infra/sqlite-database-admission.js";
import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPluginRegistryGatewayOwner } from "../../plugins/registry-lifecycle.js";
import {
  getPluginRegistryForContext,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import {
  getGatewayRestartDrainSignal,
  runWithGatewayDetachedWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import {
  beginSessionEffect,
  bindSessionControllerTarget,
  captureSessionTarget,
} from "../../sessions/session-controller.lifecycle.js";
import { runWithSessionControllerCleanup } from "../../sessions/session-controller.owner-context.js";
import { runOutsideAsyncWorkScope } from "../../shared/async-work-scope.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import { createCommandBudget } from "../command/maintenance-budget.js";
import {
  loadAgentRunnerMemoryRuntime,
  loadSessionStoreRuntime,
} from "../command/runtime-loaders.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../prepared-model-runtime-generation-scope.js";
import {
  clearOwedNotes,
  readOwedNotesSource,
  restoreHeldIdleSummary,
  settleIdleSummaryNotes,
} from "../prompt-cache-idle-summary-store.js";
import { promptCacheKeepWarmCandidateKey } from "../prompt-cache-keep-warm-candidates.js";
import { createSessionMaintenanceOwner } from "./coordinator.js";

const log = createSubsystemLogger("agents/session-maintenance");
export type SessionMaintenanceRequest = {
  sourceTarget: Omit<CapturedSessionTranscriptTargetBinding, "agentId"> &
    Pick<FollowupRun["run"], "agentId">;
  sourceIdentities: readonly DatabasePathIdentity[];
  prepared: {
    cfg: OpenClawConfig;
    sessionKey?: string;
    storePath: string;
    timeoutMs: number;
    runtimePolicySessionKey?: string;
  };
  followupRun: FollowupRun;
  sessionId: string;
  lifecycleRevision: SessionEntry["lifecycleRevision"];
  lifecycleGeneration: string;
  startedAt: number;
  oneShotCliRun?: boolean;
  /** The turn yielded: only an early summary starts behind it. */
  earlySummaryOnly?: boolean;
  compactionPending?: true;
  owedNotes?: true;
  /** Compaction count of a ready early summary: the notes of the history it replaces are due. */
  earlySummaryReady?: number;
};

export async function prepareSessionMaintenanceRequest(
  request: Omit<SessionMaintenanceRequest, "sourceTarget" | "sourceIdentities">,
): Promise<SessionMaintenanceRequest | undefined> {
  const sessionKey = request.prepared.sessionKey;
  if (!sessionKey || request.oneShotCliRun || isIncognitoSessionKey(sessionKey)) {
    return undefined;
  }
  try {
    const sourceTarget = captureSessionTranscriptTargetBinding({
      agentId: request.followupRun.run.agentId,
      sessionId: request.sessionId,
      storePath: request.prepared.storePath,
      sessionKey,
    });
    const target = resolveUnsuffixedSqliteTargetFromSessionStorePath(sourceTarget.storePath);
    const admitted =
      isMainThread && (target.agentId || target.shared)
        ? getSqliteDatabaseAdmissionSourceForPath(target.path)
        : undefined;
    if (admitted && hasSqliteDatabaseSchemaAdmissionForIdentity(admitted.identity)) {
      return {
        ...request,
        sourceTarget,
        sourceIdentities: [{ ...admitted.identity, canonicalPath: admitted.canonicalPath }],
      };
    }
    const { prepareSessionStoreCandidatesInWorker } = await loadSessionStoreRuntime();
    const { write } = await prepareSessionStoreCandidatesInWorker({
      write: { storePath: sourceTarget.storePath },
    });
    if (
      !write ||
      (write.candidates.some((candidate) => candidate.scope) && !write.familyListingComplete)
    ) {
      throw new Error("Session maintenance source inventory is incomplete");
    }
    return { ...request, sourceTarget, sourceIdentities: write.identities };
  } catch (error) {
    log.warn(`Optional session maintenance source unavailable: ${formatErrorMessage(error)}`);
    return undefined;
  }
}

export function createSessionMaintenanceFollowup(params: {
  run: Pick<
    FollowupRun["run"],
    | "agentId"
    | "agentDir"
    | "workspaceDir"
    | "cwd"
    | "messageProvider"
    | "agentAccountId"
    | "chatType"
    | "conversationRoutePeerId"
    | "conversationToolPolicy"
    | "requesterOrigin"
    | "operatorProfileId"
    | "sessionUserProfileId"
    | "conversationId"
    | "messageThreadId"
    | "groupId"
    | "groupChannel"
    | "groupSpace"
    | "skillsSnapshot"
    | "thinkingCatalog"
    | "skipProviderRuntimeHints"
    | "thinkLevel"
    | "fastMode"
    | "fastModeOverride"
    | "fastModeAutoOnSeconds"
    | "fastModeAutoOnSecondsOverride"
    | "verboseLevel"
    | "timeoutMs"
    | "senderIsOwner"
  >;
  sessionEntry: SessionEntry;
  cfg: OpenClawConfig;
  sessionKey?: string;
  runtimePolicySessionKey?: string;
  provider: string;
  model: string;
  auth: Pick<FollowupRun["run"], "authProfileId" | "authProfileIdSource">;
  operatorAuthority?: FollowupRun["operatorAuthority"];
}): FollowupRun {
  const { run, sessionEntry } = params;
  return {
    prompt: "",
    enqueuedAt: Date.now(),
    run: {
      agentId: run.agentId,
      agentDir: run.agentDir,
      sessionId: sessionEntry.sessionId,
      sessionKey: params.sessionKey,
      sessionFile: params.sessionKey ?? sessionEntry.sessionId,
      workspaceDir: run.workspaceDir,
      cwd: run.cwd ?? run.workspaceDir,
      runtimePolicySessionKey: params.runtimePolicySessionKey ?? params.sessionKey,
      config: params.cfg,
      messageProvider: run.messageProvider,
      agentAccountId: run.agentAccountId,
      chatType: run.chatType,
      conversationRoutePeerId: run.conversationRoutePeerId,
      conversationToolPolicy: run.conversationToolPolicy,
      requesterOrigin: run.requesterOrigin,
      operatorProfileId: run.operatorProfileId,
      sessionUserProfileId: run.sessionUserProfileId,
      conversationId: run.conversationId,
      messageThreadId: run.messageThreadId,
      groupId: run.groupId,
      groupChannel: run.groupChannel,
      groupSpace: run.groupSpace,
      provider: params.provider,
      model: params.model,
      authProfileId: params.auth.authProfileId,
      authProfileIdSource: params.auth.authProfileIdSource,
      blockReplyBreak: "message_end",
      skillsSnapshot: run.skillsSnapshot,
      thinkingCatalog: run.thinkingCatalog,
      skipProviderRuntimeHints: run.skipProviderRuntimeHints,
      thinkLevel: run.thinkLevel,
      fastMode: run.fastMode,
      fastModeOverride: run.fastModeOverride,
      fastModeAutoOnSeconds: run.fastModeAutoOnSeconds,
      fastModeAutoOnSecondsOverride: run.fastModeAutoOnSecondsOverride,
      verboseLevel: run.verboseLevel ?? "off",
      timeoutMs: run.timeoutMs,
      senderIsOwner: false,
    },
    memoryAudienceSenderIsOwner: run.senderIsOwner === true,
    ...(params.operatorAuthority ? { operatorAuthority: params.operatorAuthority } : {}),
  };
}

export function scheduleSessionMaintenance(
  request: SessionMaintenanceRequest,
  afterOwnerSettles?: Promise<boolean>,
): void {
  const { prepared, followupRun, sourceTarget, sourceIdentities } = request;
  const sessionKey = sourceTarget.sessionKey;
  const sessionReadScope = { ...sourceTarget, readConsistency: "latest" as const };
  if (request.oneShotCliRun) {
    log.debug("Optional session maintenance skipped: one-shot CLI owns no post-return runtime.");
    return;
  }
  const pluginRegistry = getPluginRegistryForContext();
  if (!pluginRegistry) {
    log.warn("Optional session maintenance skipped: no active plugin registry.");
    return;
  }
  const gatewayOwner = getPluginRegistryGatewayOwner(pluginRegistry);
  const resolveGatewayContext = fenceScheduledGatewayContextResolver(
    getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext,
  );
  const budget = createCommandBudget(request.startedAt, prepared.timeoutMs);
  if (budget.remainingMs() === 0) {
    budget.dispose();
    return;
  }
  let readSource: CapturedSessionEntryCurrentRead | undefined;
  const interrupted = new AbortController();
  const target = captureSessionTarget({
    storeScope: prepared.storePath,
    sessionKey,
    incarnation: request.sessionId,
    agentId: followupRun.run.agentId,
  });
  const owner = createSessionMaintenanceOwner({
    sessionKey,
    target,
    preemptible: true,
    abortSignal: AbortSignal.any([interrupted.signal, budget.signal]),
  });
  const assertCurrent = () => {
    owner.assertCurrent();
    assertAgentRunLifecycleGenerationCurrent(request.lifecycleGeneration);
    if (resolveGatewayContext && !resolveGatewayContext()) {
      throw createAbortError("Optional maintenance Gateway instance retired");
    }
    readSource?.assertSourceCurrent();
  };
  let notesFailed = false;
  const run = runOutsidePreparedModelRuntimePluginGenerationScope(() =>
    runOutsidePluginRuntimeGenerationScope(() =>
      runWithSessionControllerCleanup(async () => {
        if (
          afterOwnerSettles &&
          !(await racePromiseWithAbortSignal(afterOwnerSettles, owner.signal))
        ) {
          log.debug(
            "Optional session maintenance skipped: foreground owner did not complete successfully.",
          );
          return;
        }
        if (
          !request.compactionPending &&
          !request.owedNotes &&
          request.earlySummaryReady === undefined
        ) {
          const { startEarlySummary } = await import("../prompt-cache-keep-warm.js");
          void runOutsideAsyncWorkScope(() =>
            startEarlySummary(
              {
                agentId: sourceTarget.agentId ?? followupRun.run.agentId,
                sessionKey,
                storePath: prepared.storePath,
              },
              getGatewayRestartDrainSignal(),
            )
              .then(async (earlySummaryReady) => {
                await Promise.allSettled([run]);
                if (earlySummaryReady !== undefined && !notesFailed) {
                  scheduleSessionMaintenance({
                    ...request,
                    prepared: { ...prepared, cfg: getRuntimeConfig() },
                    startedAt: Date.now(),
                    earlySummaryOnly: false,
                    earlySummaryReady,
                  });
                }
              })
              .catch((error: unknown) => {
                log.warn(`Early compaction summary failed: ${formatErrorMessage(error)}`);
              }),
          );
        }
        if (request.earlySummaryOnly) {
          return;
        }
        const currentRegistry = gatewayOwner ? gatewayOwner.current() : pluginRegistry;
        if (!currentRegistry) {
          throw createAbortError("Optional maintenance plugin runtime retired");
        }
        await withPluginRuntimeGatewayRequestScope(
          {
            pluginRegistry: currentRegistry,
            resolveGatewayContext,
            isWebchatConnect: () => false,
          },
          () =>
            owner.run({
              admit: (runAdmitted) =>
                runWithGatewayDetachedWorkAdmission(
                  async () =>
                    await withSessionTurn(
                      {
                        sessionKey,
                        storePath: prepared.storePath,
                        sessionId: request.sessionId,
                        agentId: followupRun.run.agentId,
                        abortSignal: owner.signal,
                        projectSessionActive: false,
                        optionalMaintenance: true,
                      },
                      async (operation, operationSignal) => {
                        if (!operation) {
                          throw new Error("Maintenance requires a session controller owner");
                        }
                        bindSessionControllerTarget(operation, target);
                        const assertTurnCurrent = () => {
                          operationSignal.throwIfAborted();
                          assertCurrent();
                        };
                        return await runAdmitted(async () => {
                          assertTurnCurrent();
                          const {
                            captureSessionEntryCurrentRead,
                            withSessionEntryReadOnlyInWorker,
                          } = await loadSessionStoreRuntime();
                          let entry: SessionEntry | undefined;
                          const admission = await beginSessionEffect({
                            producer: "agent-session-maintenance",
                            agentId: followupRun.run.agentId,
                            scope: prepared.storePath,
                            identities: [sessionKey, request.sessionId],
                            signal: operationSignal,
                            operation,
                            onInterrupt: () =>
                              interrupted.abort(
                                createAbortError(
                                  "Session maintenance writer admission interrupted",
                                ),
                              ),
                            assertAllowed: async () => {
                              assertTurnCurrent();
                              entry = await withSessionEntryReadOnlyInWorker(
                                sessionReadScope,
                                assertTurnCurrent,
                                async (read, source) => {
                                  if (!read.ok) {
                                    throw read.error;
                                  }
                                  const captured = captureSessionEntryCurrentRead(
                                    sessionReadScope,
                                    source,
                                  );
                                  if (
                                    (readSource &&
                                      (captured.kind !== readSource.kind ||
                                        (captured.kind === "file" &&
                                          readSource.kind === "file" &&
                                          (captured.source.agentId !== readSource.source.agentId ||
                                            captured.source.path !== readSource.source.path ||
                                            captured.source.databaseIdentity !==
                                              readSource.source.databaseIdentity ||
                                            captured.source.databaseBirthtime !==
                                              readSource.source.databaseBirthtime)))) ||
                                    (captured.kind === "file" &&
                                      !sourceIdentities.some(
                                        (identity) =>
                                          identity.canonicalPath === captured.source.path &&
                                          identity.key ===
                                            `file:${captured.source.databaseIdentity}` &&
                                          identity.birthtime === captured.source.databaseBirthtime,
                                      ))
                                  ) {
                                    throw createAbortError(
                                      "Session maintenance database changed before admission",
                                    );
                                  }
                                  readSource ??= captured;
                                  return read.value;
                                },
                              );
                              assertTurnCurrent();
                              if (
                                !entry ||
                                entry.sessionId !== request.sessionId ||
                                entry.lifecycleRevision !== request.lifecycleRevision
                              ) {
                                throw createAbortError(
                                  "Session changed before optional maintenance admission",
                                );
                              }
                              if (entry.pendingFinalDelivery && !request.owedNotes) {
                                throw createAbortError(
                                  "Optional maintenance skipped while final delivery is pending",
                                );
                              }
                            },
                          });
                          try {
                            await admission.run(async () => {
                              assertTurnCurrent();
                              if (!entry) {
                                throw createAbortError(
                                  "Session maintenance has no admitted session",
                                );
                              }
                              const sessionStore = { [sessionKey]: entry };
                              const memory = await loadAgentRunnerMemoryRuntime();
                              followupRun.run.timeoutMs = budget.remainingMs();
                              assertTurnCurrent();
                              const agentId = sourceTarget.agentId ?? followupRun.run.agentId;
                              const key = promptCacheKeepWarmCandidateKey(agentId, sessionKey);
                              const heldTarget = {
                                ...sourceTarget,
                                agentId,
                                sessionId: request.sessionId,
                              };
                              const row = { agentId, sessionKey, storePath: prepared.storePath };
                              const held = restoreHeldIdleSummary({
                                key,
                                target: heldTarget,
                                entry,
                                row,
                                config: prepared.cfg,
                              });
                              const notesOwed = readOwedNotesSource(entry) !== undefined;
                              if (notesOwed !== (request.owedNotes === true)) {
                                return;
                              }
                              const compactionPending =
                                request.compactionPending ??
                                (notesOwed ||
                                  (held?.notesDue &&
                                    request.earlySummaryReady === (entry.compactionCount ?? 0)));
                              if (held && !held.notesDue && !compactionPending) {
                                return;
                              }
                              const { outcome } = await memory.runMemoryFlushIfNeeded({
                                backgroundMaintenance: true,
                                cfg: prepared.cfg,
                                followupRun,
                                promptForEstimate: "",
                                ...(compactionPending ? { compactionPending } : {}),
                                defaultModel: followupRun.run.model,
                                resolvedVerboseLevel: followupRun.run.verboseLevel ?? "off",
                                sessionEntry: entry,
                                sessionStore,
                                sessionKey,
                                runtimePolicySessionKey:
                                  prepared.runtimePolicySessionKey ?? sessionKey,
                                storePath: prepared.storePath,
                                replyOperation: operation,
                                abortSignal: operationSignal,
                              });
                              notesFailed = outcome === "failed";
                              assertTurnCurrent();
                              if (notesOwed && !notesFailed) {
                                await clearOwedNotes(key, row);
                              }
                              const compactionDecides =
                                outcome === "skipped" &&
                                entry.memoryFlush?.kind === "succeeded" &&
                                entry.memoryFlush.through !== undefined;
                              if (compactionPending && !notesFailed && !compactionDecides) {
                                await settleIdleSummaryNotes(key, heldTarget);
                              }
                            });
                          } finally {
                            admission.release();
                          }
                        });
                      },
                    ),
                  "session-maintenance",
                  owner.signal,
                ),
            }),
        );
      }),
    ),
  );
  void owner
    .track(run)
    .catch((error: unknown) => {
      if (owner.signal.aborted || isAbortError(error)) {
        log.debug(`Optional session maintenance cancelled: ${formatErrorMessage(error)}`);
      } else {
        log.warn(`Optional session maintenance failed: ${formatErrorMessage(error)}`);
      }
    })
    .finally(() => budget.dispose());
}
