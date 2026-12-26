import type { Result } from "@openclaw/normalization-core/result";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { appendAgentRunFailure } from "../../agents/agent-run-result.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { recordModelFallbackStop } from "../../agents/failover-error.js";
import { resolveSandboxToolPolicyForAgent } from "../../agents/sandbox/tool-policy.js";
import type { SessionPlacementTurnParams } from "../../agents/session-placement-admission.js";
import { withSessionPlacementComputer } from "../../agents/session-placement-computer.js";
import { withSessionSkillResources } from "../../agents/session-placement-skill-resources.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { appendSessionTranscriptReport } from "../../config/sessions/session-accessor.sqlite-transcript-reports.js";
import { withSessionTranscriptHydrationCaller } from "../../config/sessions/session-transcript-hydration-caller.js";
import {
  SessionTranscriptWriterClaimReboundError,
  withSessionTranscriptWriteAssertion,
} from "../../config/sessions/transcript-write-context.js";
import {
  attachErrorDiagnostic,
  formatErrorMessageForDisplay,
} from "../../infra/error-diagnostics.js";
import { collectNestedErrorCandidates } from "../../infra/error-graph-internal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { redactSensitiveText } from "../../logging/redact.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { createWorkerWorkspaceConflictTranscriptHandlers } from "../worker-workspace-conflict-transcript.js";
import type { PreparedWorkerComputer } from "./computer-transport.js";
import { projectWorkerSessionPlacement } from "./placement-projector.js";
import type {
  WorkerSessionPlacementRecord,
  WorkerSessionPlacementStore,
  WorkerSessionTurnClaim,
} from "./placement-store.js";
import { findPendingWorkerWorkspaceResult } from "./placement-workspace-result.js";
import type { WorkerEnvironmentService } from "./service.js";
import {
  createWorkerWorkspaceReconcileRequest,
  type WorkerSessionWorkspace,
} from "./session-workspace.js";
import { transferSkillResources } from "./skill-resource-transfer.js";
import {
  WorkerRunnerUnavailableError,
  WorkerTunnelOwnerDisconnectedError,
  type WorkerTunnelHandle,
} from "./tunnel-contract.js";
import {
  hasAppliedWorkspaceSave,
  hasUnfinishedWorkspaceSave,
  holdsUnsavedDeviceWorkspace,
} from "./unsaved-device-workspace.js";
import type { placeChildOnParentProfile } from "./worker-session-tool-executor.js";
import { latestDurableWorkspaceConflict, waitForTurnOperation } from "./worker-turn-admission.js";
import { prepareWorkerTurnAttachments } from "./worker-turn-attachments.js";
import { WorkerWorkspaceReconciliationError } from "./worker-turn-failure.js";
import { resolveWorkerTurnTranscriptTarget } from "./worker-turn-transcript-target.js";
import {
  formatWorkspaceConflictSummary,
  WORKSPACE_CONFLICT_CLEARED_TRANSCRIPT_TYPE,
  WORKSPACE_CONFLICT_TRANSCRIPT_TYPE,
  type WorkerWorkspaceResultConflict,
} from "./workspace-conflicts.js";
import { verifyReconciledWorkspaceFinal } from "./workspace-finalize.js";
import type { WorkerWorkspaceOperationCoordinator } from "./workspace-operation-coordinator.js";
import {
  createWorkspaceResultJournal,
  finalizeWorkspaceResultConflicts,
  resumeWorkspaceAfterResultFailure,
  settleStagedWorkspaceResult,
} from "./workspace-result-settlement.js";
import {
  WORKER_INPUT_RESULT_SUFFIX,
  workerWorkspaceResultRef,
} from "./workspace-result-staging.js";

type ActiveWorkerPlacement = Extract<WorkerSessionPlacementRecord, { state: "active" }>;
type WorkspaceConflictReport = Required<WorkerWorkspaceResultConflict> & {
  summary: string;
};

const OUTDATED_WORKSPACE_NOTE =
  "OpenClaw could not sync this workspace with the Gateway before this turn. Files added or changed on the Gateway since the last sync may be missing or outdated here. If the user refers to such a file, tell them.";

function workspaceError(error: unknown): string {
  const message = redactSensitiveText(formatErrorMessage(error), { mode: "tools" })
    .replace(/\s+/gu, " ")
    .trim();
  return truncateUtf16Safe(message || "cloud worker turn failed", 1_024);
}

function retainRemoteExecCleanupFailure(error: unknown, diagnostic?: string): Error {
  const primary = error instanceof Error ? error : new Error(formatErrorMessage(error));
  recordModelFallbackStop(primary);
  return diagnostic
    ? attachErrorDiagnostic(primary, formatErrorMessageForDisplay(primary, diagnostic))
    : primary;
}

export function workerWorkspaceFailure(
  executionError: unknown,
  reconciliationError: unknown,
): Error {
  const executionMessage = formatErrorMessageForDisplay(executionError);
  const reconciliationDetail =
    reconciliationError instanceof WorkerWorkspaceReconciliationError &&
    reconciliationError.cause !== undefined
      ? reconciliationError.cause
      : reconciliationError;
  const reconciliationFailure = new WorkerWorkspaceReconciliationError(
    workspaceError(reconciliationDetail),
    { cause: reconciliationDetail },
  );
  return new Error(
    `${executionMessage}\n\nWorkspace recovery also failed: ${reconciliationFailure.message}. ` +
      "Remote changes may not have been applied locally. Resolve the workspace error, then retry.",
    { cause: reconciliationFailure },
  );
}

export async function recoverWorkspaceBeforeTurn(params: {
  environments: Pick<WorkerEnvironmentService, "get">;
  tunnel: WorkerTunnelHandle;
  placement: ActiveWorkerPlacement;
  placements: WorkerSessionPlacementStore;
  turn: Parameters<typeof resolveWorkerTurnTranscriptTarget>[0];
  turnClaim: WorkerSessionTurnClaim;
  workspaceOperations: WorkerWorkspaceOperationCoordinator;
  workspace: WorkerSessionWorkspace;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  if (params.workspace.kind !== "local") {
    return undefined;
  }
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    if (!params.placements.validateTurnClaim(params.turnClaim)) {
      throw new Error("Cloud worker workspace recovery lost its turn claim");
    }
  };
  try {
    assertCurrent();
    await params.placements.markWorkspaceResultPending(params.turnClaim, assertCurrent);
    await reconcileWorkspaceAfterTurn({
      environments: params.environments,
      placement: params.placement,
      placements: params.placements,
      turnClaim: params.turnClaim,
      workspaceOperations: params.workspaceOperations,
      workspace: params.workspace,
      beforeTurnSignal: params.signal,
      tunnel: params.tunnel,
      transcriptTarget: resolveWorkerTurnTranscriptTarget(params.turn),
      beforeTurn: true,
    });
    return undefined;
  } catch (error) {
    const disconnected = collectNestedErrorCandidates(error).some(
      (cause) => cause instanceof WorkerTunnelOwnerDisconnectedError,
    );
    const aborted = params.signal?.aborted && error === params.signal.reason;
    if (
      !disconnected &&
      !aborted &&
      params.turnClaim.owner.kind === "local" &&
      params.placements.validateTurnClaim(params.turnClaim)
    ) {
      const pending = await findPendingWorkerWorkspaceResult(params.placements, params.turnClaim);
      if (
        pending &&
        holdsUnsavedDeviceWorkspace(
          params.environments.get(params.placement.environmentId),
          params.placement,
          pending,
        ) &&
        !(await hasUnfinishedWorkspaceSave(params.placements, pending))
      ) {
        await params.placements.abandonWorkspaceResult(pending, assertCurrent);
        return OUTDATED_WORKSPACE_NOTE;
      }
    }
    if (params.placements.validateWorkspaceResultClaim(params.turnClaim)) {
      const cancelled =
        disconnected &&
        (await params.placements
          .cancelWorkspaceResultAndReleaseTurn(params.turnClaim, { reason: "node-disconnect" })
          .then(
            () => true,
            () => false,
          ));
      if (!cancelled && params.placements.validateWorkspaceResultClaim(params.turnClaim)) {
        await params.placements.handoffWorkspaceResultRecovery(params.turnClaim);
      }
    }
    if (aborted) {
      throw error;
    }
    throw disconnected
      ? new WorkerRunnerUnavailableError()
      : new WorkerWorkspaceReconciliationError(
          `Cloud worker workspace recovery could not complete: ${workspaceError(error)}`,
          { cause: error },
        );
  }
}

export async function reconcileWorkspaceAfterTurn(params: {
  environments: Pick<WorkerEnvironmentService, "get">;
  placement: ActiveWorkerPlacement;
  placements: WorkerSessionPlacementStore;
  turnClaim: WorkerSessionTurnClaim;
  workspaceOperations: WorkerWorkspaceOperationCoordinator;
  workspace: WorkerSessionWorkspace;
  transcriptTarget: ReturnType<typeof resolveWorkerTurnTranscriptTarget>;
  tunnel: WorkerTunnelHandle;
  beforeTurn?: true;
  beforeTurnSignal?: AbortSignal;
  prepareAcceptedWorkspacePublication?: (claim: WorkerSessionTurnClaim) => Promise<void>;
  publishAcceptedWorkspace?: (claim: WorkerSessionTurnClaim) => Promise<void>;
}): Promise<WorkspaceConflictReport | undefined> {
  if (params.workspace.kind === "device-folder") {
    await params.placements.prepareWorkspaceResultClaim(params.turnClaim);
    if (!params.placements.validateWorkspaceResultClaim(params.turnClaim)) {
      throw new Error("Device folder turn lost its placement owner");
    }
    await params.placements.acceptWorkspaceResult(params.turnClaim);
    await params.placements.closeWorkerTurnToolState(params.turnClaim);
    await params.placements.completeWorkspaceResultAndReleaseTurn(params.turnClaim);
    return undefined;
  }
  const transcriptTarget = { ...params.transcriptTarget };
  const assertResultCurrent = () => {
    if (!params.placements.validateWorkspaceResultClaim(params.turnClaim)) {
      throw new Error("Cloud worker workspace result lost its placement owner");
    }
    resolveWorkerTurnTranscriptTarget({ ...transcriptTarget, sessionTarget: transcriptTarget });
  };
  await params.placements.prepareWorkspaceResultClaim(params.turnClaim);
  const completed = await withSessionTranscriptHydrationCaller("workspace-result", () =>
    SessionManager.openAsync(transcriptTarget),
  );
  const currentPlacement = params.placements.preparedWorkspaceResultPlacement(params.turnClaim);
  if (currentPlacement?.state !== "active" && currentPlacement?.state !== "draining") {
    throw new Error("Cloud worker placement changed before workspace reconciliation");
  }
  assertResultCurrent();
  const priorWorkspaceConflict =
    currentPlacement.workspaceResultConflict ??
    latestDurableWorkspaceConflict(completed.getBranch());
  const pendingResult = params.placements.preparedWorkspaceResult(params.turnClaim);
  if (!pendingResult) {
    throw new Error("Cloud worker completed without a durable workspace-result fence");
  }
  const assertWorkspaceResultCurrent = () => {
    params.beforeTurnSignal?.throwIfAborted();
    if (!params.placements.validateWorkspaceResultClaim(params.turnClaim)) {
      throw new Error("Cloud worker workspace result lost its placement owner");
    }
  };
  let workspaceConflict: WorkspaceConflictReport | undefined;
  try {
    const reconcile = async () => {
      if (pendingResult.repositoryDiskAuthority) {
        assertResultCurrent();
        await params.prepareAcceptedWorkspacePublication?.(params.turnClaim).catch(() => undefined);
        await params.placements.acceptWorkspaceResult(params.turnClaim, assertResultCurrent);
        assertResultCurrent();
        await params.publishAcceptedWorkspace?.(params.turnClaim);
        assertResultCurrent();
        if (params.turnClaim.owner.kind === "worker") {
          await params.placements.closeWorkerTurnToolState(params.turnClaim);
        }
        await params.placements.completeWorkspaceResultAndReleaseTurn(
          params.turnClaim,
          assertResultCurrent,
        );
        return;
      }
      const journal = createWorkspaceResultJournal({
        placement: currentPlacement,
        placements: params.placements,
        turnClaim: params.turnClaim,
        assertCurrent: assertWorkspaceResultCurrent,
      });
      if (!params.placements.validateTurnClaim(params.turnClaim)) {
        throw new Error("Cloud worker workspace result lost its turn claim");
      }
      const quiescence = await params.tunnel.quiesceWorkspace(currentPlacement.remoteWorkspaceDir);
      let resumeAttempted = false;
      try {
        const stagedResultRef = workerWorkspaceResultRef(
          params.turnClaim.claimId + (params.beforeTurn ? WORKER_INPUT_RESULT_SUFFIX : ""),
        );
        const reconciliation = await params.tunnel.reconcileWorkspace(
          createWorkerWorkspaceReconcileRequest({
            workspace: params.workspace,
            remoteWorkspaceDir: currentPlacement.remoteWorkspaceDir,
            baseManifestRef: currentPlacement.workspaceBaseManifestRef,
            journal: journal.adapter,
            stagedResult: {
              ref: stagedResultRef,
              record: (ref, workspaceId) =>
                params.placements.recordStagedWorkspaceResult(
                  params.turnClaim,
                  ref,
                  workspaceId,
                  assertWorkspaceResultCurrent,
                ),
            },
            assertCurrent: assertWorkspaceResultCurrent,
          }),
        );
        const applied = await verifyReconciledWorkspaceFinal(reconciliation, quiescence);
        if (!journal.wasAccepted()) {
          throw new Error("Cloud worker workspace reconciliation was not durably accepted");
        }
        if (params.prepareAcceptedWorkspacePublication) {
          await params.prepareAcceptedWorkspacePublication(params.turnClaim).catch(() => undefined);
        }
        await params.placements.acceptWorkspaceResult(params.turnClaim, assertResultCurrent);
        const recordedStagedResultRef = params.placements.preparedWorkspaceResult(
          params.turnClaim,
        )?.stagedResultRef;
        assertResultCurrent();
        if (applied?.conflictPaths.length && !recordedStagedResultRef) {
          throw new Error("Cloud workspace conflict has no staged result reference");
        }
        const conflictRetained = await finalizeWorkspaceResultConflicts({
          assertCurrent: assertResultCurrent,
          placements: params.placements,
          turnClaim: params.turnClaim,
          conflictPaths: applied?.conflictPaths ?? [],
          priorConflict: priorWorkspaceConflict,
          retainPriorConflict: params.beforeTurn,
          stagedResultRef: recordedStagedResultRef,
          workspace: params.workspace,
          report: async (report) => {
            const committedConflict =
              "cleared" in report
                ? undefined
                : {
                    ...report,
                    summary: formatWorkspaceConflictSummary(
                      report.paths,
                      report.stagedResultRef,
                      report.totalCount,
                    ),
                  };
            const appended = await withSessionTranscriptWriteAssertion(
              transcriptTarget,
              assertResultCurrent,
              () =>
                appendSessionTranscriptReport(transcriptTarget, {
                  kind: "custom",
                  customTypes: [],
                  selectReport: () =>
                    committedConflict
                      ? {
                          customType: WORKSPACE_CONFLICT_TRANSCRIPT_TYPE,
                          content: committedConflict.summary,
                          display: true,
                          details: {
                            paths: committedConflict.paths,
                            stagedResultRef: committedConflict.stagedResultRef,
                            totalCount: committedConflict.totalCount,
                          },
                        }
                      : {
                          customType: WORKSPACE_CONFLICT_CLEARED_TRANSCRIPT_TYPE,
                          content:
                            "A later cloud workspace result superseded the previous conflict.",
                          display: false,
                        },
                }),
            );
            if (!appended.ok) {
              throw new SessionTranscriptWriterClaimReboundError(appended.error);
            }
            if (committedConflict) {
              assertResultCurrent();
              workspaceConflict = committedConflict;
            }
          },
        });
        await params.publishAcceptedWorkspace?.(params.turnClaim);
        await settleStagedWorkspaceResult({
          assertCurrent: assertResultCurrent,
          placements: params.placements,
          turnClaim: params.turnClaim,
          workspace: params.workspace,
          stagedResultRef: recordedStagedResultRef,
          conflictRetained,
          ...(params.beforeTurn
            ? {
                closeToolState: false as const,
                complete: async () => {
                  const pending = params.placements.preparedWorkspaceResult(params.turnClaim);
                  if (!pending) {
                    throw new Error("Cloud worker input refresh lost its pending result");
                  }
                  await params.placements.abandonWorkspaceResult(pending, assertResultCurrent);
                  return currentPlacement;
                },
              }
            : {}),
          beforeComplete: async () => {
            resumeAttempted = true;
            await quiescence.resume();
          },
        });
      } catch (error) {
        if (!resumeAttempted) {
          await resumeWorkspaceAfterResultFailure(quiescence, currentPlacement.sessionId);
        }
        throw error;
      }
    };
    await params.workspaceOperations.run(
      currentPlacement.environmentId,
      reconcile,
      params.beforeTurnSignal,
    );
  } catch (error) {
    if (params.beforeTurnSignal?.aborted && error === params.beforeTurnSignal.reason) {
      throw error;
    }
    const pending = params.placements.preparedWorkspaceResult(params.turnClaim);
    const unsaved =
      pending?.workspaceAcceptedAtMs === null &&
      holdsUnsavedDeviceWorkspace(
        params.environments.get(currentPlacement.environmentId),
        currentPlacement,
      ) &&
      !(await hasAppliedWorkspaceSave(params.placements, pending).catch(() => true));
    await createWorkerWorkspaceConflictTranscriptHandlers(transcriptTarget, assertResultCurrent)
      .reportFailure(
        workspaceError(error),
        unsaved ? { directory: currentPlacement.remoteWorkspaceDir, chat: "running" } : undefined,
      )
      .catch(() => undefined);
    if (params.beforeTurn) {
      throw error;
    }
    throw new WorkerWorkspaceReconciliationError(
      `Cloud worker finished, but its workspace result could not be reconciled: ${workspaceError(error)}`,
      { cause: error },
    );
  }
  return workspaceConflict;
}

export async function executeRemoteExecTurn(params: {
  environments: Pick<WorkerEnvironmentService, "get" | "startTunnel"> &
    Partial<Pick<WorkerEnvironmentService, "prepareComputer">>;
  onHandoff: (custody?: { requiresTerminalReceipt: true }) => void;
  placement: ActiveWorkerPlacement;
  placements: WorkerSessionPlacementStore;
  workspaceOperations: WorkerWorkspaceOperationCoordinator;
  turn: SessionPlacementTurnParams;
  turnClaim: WorkerSessionTurnClaim;
  workspace: WorkerSessionWorkspace;
  runLocal: () => Promise<EmbeddedAgentRunResult>;
  assertRunCurrent?: () => void;
  prepareAcceptedWorkspacePublication?: (claim: WorkerSessionTurnClaim) => Promise<void>;
  publishAcceptedWorkspace?: (claim: WorkerSessionTurnClaim) => Promise<void>;
  /** Places sessions_spawn children on this placement's exact profile. */
  childPlacement?: Pick<
    Parameters<typeof placeChildOnParentProfile>[0],
    "dispatchChild" | "waitForInitialPlacement"
  >;
}): Promise<EmbeddedAgentRunResult> {
  const environment = params.environments.get(params.placement.environmentId);
  if (
    !environment ||
    environment.state !== "attached" ||
    environment.ownerEpoch !== params.placement.activeOwnerEpoch ||
    environment.bootstrapReceipt?.bundleHash !== params.placement.workerBundleHash ||
    environment.attachedSessionIds.length !== 1 ||
    environment.attachedSessionIds[0] !== params.placement.sessionId
  ) {
    throw new Error("Active remote-exec placement does not match its attached environment");
  }
  params.assertRunCurrent?.();
  const tunnel = await waitForTurnOperation({
    start: () =>
      params.environments.startTunnel({
        environmentId: params.placement.environmentId,
        ownerEpoch: params.placement.activeOwnerEpoch,
      }),
    ...(params.turn.abortSignal ? { signal: params.turn.abortSignal } : {}),
    timeoutMs: params.turn.timeoutMs,
  });
  params.assertRunCurrent?.();
  const outdatedNote = await recoverWorkspaceBeforeTurn({
    ...params,
    tunnel,
    signal: params.turn.abortSignal,
  });
  params.assertRunCurrent?.();
  const transcriptTarget = resolveWorkerTurnTranscriptTarget(params.turn);
  const attachmentNote = await prepareWorkerTurnAttachments({
    turn: params.turn,
    tunnel,
    remoteWorkspaceDir: params.placement.remoteWorkspaceDir,
    assertRunCurrent: params.assertRunCurrent,
    assertCurrent: () => {
      if (!params.placements.validateTurnClaim(params.turnClaim)) {
        throw new Error("Cloud attachment transfer lost its turn claim");
      }
    },
  });
  params.assertRunCurrent?.();
  await params.placements.markWorkspaceResultPending(params.turnClaim, params.assertRunCurrent);
  params.assertRunCurrent?.();
  params.onHandoff();
  let execution: Result<EmbeddedAgentRunResult, unknown>;
  let executionActive = true;
  const originalPrompt = params.turn.prompt;
  const originalTranscriptPrompt = params.turn.transcriptPrompt;
  let computer: PreparedWorkerComputer | undefined;
  let skillResources: Awaited<ReturnType<typeof transferSkillResources>>;
  try {
    skillResources = await transferSkillResources({
      snapshot: params.turn.skillsSnapshot,
      workspaceDir: params.turn.workspaceDir,
      explicitSelections: params.turn.explicitSkillSelections,
      tunnel,
      remoteWorkspaceDir: params.placement.remoteWorkspaceDir,
      signal: params.turn.abortSignal,
      assertRunCurrent: params.assertRunCurrent,
      assertCurrent: () => {
        const current = params.environments.get(environment.environmentId);
        if (
          !params.placements.validateTurnClaim(params.turnClaim) ||
          current?.state !== "attached" ||
          current.ownerEpoch !== environment.ownerEpoch ||
          current.leaseId !== environment.leaseId
        ) {
          throw new Error("Skill transfer lost its exact placement authority.");
        }
      },
    });
    params.assertRunCurrent?.();
    computer = await params.environments.prepareComputer?.(params.turnClaim);
    params.assertRunCurrent?.();
    const sandboxToolPolicy = resolveSandboxToolPolicyForAgent(
      params.turn.config,
      params.placement.agentId,
      {
        containedToolNames: computer ? ["computer"] : [],
      },
    );
    const notes = [outdatedNote, attachmentNote].filter(Boolean);
    if (notes.length > 0) {
      params.turn.transcriptPrompt ??= originalPrompt;
      params.turn.prompt = [originalPrompt, ...notes].join("\n\n");
    }
    const childPlacement = params.childPlacement;
    const inheritedChildPlacement = childPlacement && {
      parentSessionKey: params.placement.sessionKey,
      place: async (
        child: { sessionId: string; sessionKey: string; agentId: string },
        assertActive: () => void,
        signal?: AbortSignal,
      ) => {
        const assertSource = () => {
          assertActive();
          params.assertRunCurrent?.();
          const current = params.environments.get(environment.environmentId);
          if (
            !executionActive ||
            !params.placements.validateTurnClaim(params.turnClaim) ||
            current?.state !== "attached" ||
            current.ownerEpoch !== environment.ownerEpoch
          ) {
            throw new Error("Cloud child placement lost its parent turn");
          }
        };
        assertSource();
        const { placeChildOnParentProfile: placeChild } =
          await import("./worker-session-tool-executor.js");
        await placeChild(
          { ...childPlacement, placements: params.placements, environments: params.environments },
          { ...child, sourceEnvironment: environment, assertSource, signal },
        );
        const record = params.placements.get(child.sessionId);
        const placement = record && projectWorkerSessionPlacement(record);
        if (placement?.state !== "active") {
          throw new Error("Cloud child placement did not become active");
        }
        return { ok: true as const, key: child.sessionKey, sessionId: child.sessionId, placement };
      },
    };
    const result = await withPluginRuntimeGatewayRequestScope(
      {
        isWebchatConnect: () => false,
        ...getPluginRuntimeGatewayRequestScope(),
        ...(inheritedChildPlacement ? { inheritedChildPlacement } : {}),
        assertNodeExecutionCurrent: (request) => {
          params.assertRunCurrent?.();
          const placement = params.placements.get(params.placement.sessionId);
          const currentEnvironment = params.environments.get(environment.environmentId);
          if (
            !executionActive ||
            params.turn.abortSignal?.aborted ||
            !params.placements.validateTurnClaim(params.turnClaim) ||
            request.runId !== params.turnClaim.runId ||
            request.agentId !== params.placement.agentId ||
            request.workspace.sessionId !== params.placement.sessionId ||
            request.workspace.sessionKey !== params.placement.sessionKey ||
            request.workspace.environmentId !== params.placement.environmentId ||
            request.workspace.ownerEpoch !== params.placement.activeOwnerEpoch ||
            request.workspace.workspaceDir !== params.placement.remoteWorkspaceDir ||
            placement?.state !== "active" ||
            placement.executionMode !== params.placement.executionMode ||
            placement.generation !== params.turnClaim.placementGeneration ||
            placement.sessionKey !== params.placement.sessionKey ||
            placement.agentId !== params.placement.agentId ||
            placement.environmentId !== params.placement.environmentId ||
            placement.activeOwnerEpoch !== params.placement.activeOwnerEpoch ||
            placement.remoteWorkspaceDir !== params.placement.remoteWorkspaceDir ||
            currentEnvironment?.state !== "attached" ||
            currentEnvironment.ownerEpoch !== environment.ownerEpoch ||
            currentEnvironment.leaseId !== environment.leaseId ||
            currentEnvironment.nodeDeviceId !== environment.nodeDeviceId ||
            currentEnvironment.nodeDeviceId !== request.nodeId ||
            currentEnvironment.attachedSessionIds.length !== 1 ||
            currentEnvironment.attachedSessionIds[0] !== params.placement.sessionId
          ) {
            throw new Error("Node execution placement changed. Start a new turn.");
          }
        },
      },
      () =>
        withSessionPlacementComputer(
          {
            runId: params.turnClaim.runId,
            agentId: params.placement.agentId,
            isActive: () => executionActive,
            sandboxToolPolicy: computer ? sandboxToolPolicy : undefined,
            bind: (run) => (computer ? computer.bind(run) : null),
          },
          () =>
            skillResources
              ? withSessionSkillResources(skillResources, params.runLocal)
              : params.runLocal(),
        ),
    );
    execution = { ok: true, value: result };
  } catch (error) {
    execution = { ok: false, error };
  } finally {
    executionActive = false;
    params.turn.prompt = originalPrompt;
    params.turn.transcriptPrompt = originalTranscriptPrompt;
  }
  try {
    await skillResources?.cleanup();
  } catch (error) {
    const primary = execution.ok ? error : execution.error;
    const diagnostic = execution.ok
      ? undefined
      : `Skill resource cleanup also failed: ${workspaceError(error)}`;
    execution = { ok: false, error: retainRemoteExecCleanupFailure(primary, diagnostic) };
  }
  try {
    await computer?.close("turn-complete");
  } catch (error) {
    const diagnostic = `Computer cleanup also failed: ${workspaceError(error)}`;
    execution = execution.ok
      ? { ok: true, value: appendAgentRunFailure(execution.value, diagnostic) }
      : { ok: false, error: retainRemoteExecCleanupFailure(execution.error, diagnostic) };
  }
  const workspaceConflict = await reconcileWorkspaceAfterTurn({
    environments: params.environments,
    placement: params.placement,
    placements: params.placements,
    turnClaim: params.turnClaim,
    workspaceOperations: params.workspaceOperations,
    workspace: params.workspace,
    transcriptTarget,
    tunnel,
    prepareAcceptedWorkspacePublication: params.prepareAcceptedWorkspacePublication,
    publishAcceptedWorkspace: params.publishAcceptedWorkspace,
  }).catch(async (reconciliationError: unknown) => {
    const isDisconnectedOwnerCurrent = () => {
      const currentEnvironment = params.environments.get(params.placement.environmentId);
      return Boolean(
        environment.nodeDeviceId &&
        currentEnvironment?.state === "attached" &&
        currentEnvironment.providerId === environment.providerId &&
        currentEnvironment.environmentId === environment.environmentId &&
        currentEnvironment.ownerEpoch === environment.ownerEpoch &&
        currentEnvironment.nodeDeviceId === environment.nodeDeviceId &&
        currentEnvironment.attachedSessionIds.length === 1 &&
        currentEnvironment.attachedSessionIds[0] === params.placement.sessionId,
      );
    };
    if (
      isDisconnectedOwnerCurrent() &&
      reconciliationError instanceof WorkerWorkspaceReconciliationError &&
      reconciliationError.cause instanceof WorkerTunnelOwnerDisconnectedError
    ) {
      await params.placements.cancelWorkspaceResultAndReleaseTurn(
        params.turnClaim,
        { reason: "node-disconnect" },
        () => {
          if (!isDisconnectedOwnerCurrent()) {
            throw new Error("Cloud worker owner changed before disconnected result settlement");
          }
        },
      );
    }
    if (!execution.ok) {
      throw workerWorkspaceFailure(execution.error, reconciliationError);
    }
    if (execution.value.meta.error) {
      throw workerWorkspaceFailure(execution.value.meta.error.message, reconciliationError);
    }
    throw reconciliationError;
  });
  if (!execution.ok) {
    throw execution.error instanceof Error
      ? execution.error
      : new Error(formatErrorMessage(execution.error));
  }
  const result = execution.value;
  if (!workspaceConflict) {
    return result;
  }
  const resultText = result.payloads
    ?.flatMap((payload) => (payload.text ? [payload.text] : []))
    .join("\n\n");
  await Promise.resolve(
    params.turn.onAgentEvent?.({
      stream: "assistant",
      data: {
        text: resultText
          ? `${resultText}\n\n${workspaceConflict.summary}`
          : workspaceConflict.summary,
        delta: `${resultText ? "\n\n" : ""}${workspaceConflict.summary}`,
      },
    }),
  ).catch(() => undefined);
  const payloads = result.payloads ?? [];
  const notice = {
    text: workspaceConflict.summary,
    ...(payloads.length > 0 ? { isStatusNotice: true } : {}),
  };
  return {
    ...result,
    payloads: [notice, ...payloads],
    meta: { ...result.meta, workspaceConflictNotice: workspaceConflict.summary },
  };
}
