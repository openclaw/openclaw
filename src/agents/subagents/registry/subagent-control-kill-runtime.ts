import { isSessionDeliveryGenerationRevokedError } from "../../../config/sessions/session-delivery-generation.js";
import { isAgentRunPendingAdmission } from "../../../infra/agent-run-capacity-wait.js";
import { throwIfSettledRejected } from "../../../infra/error-graph-internal.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import {
  getGatewayContextResolver,
  getInProcessGatewayRequestContext,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { createLifecycleDiagnosticWaitRecorder } from "../../../sessions/session-controller.lifecycle-diagnostics.js";
import { captureSessionControllerEffects } from "../../../sessions/session-controller.lifecycle-work.js";
import {
  runSessionMutation,
  captureSessionTarget,
  SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
  waitForSessionControllerSettlement,
} from "../../../sessions/session-controller.lifecycle.js";
import { isCurrentSessionControllerOperation } from "../../../sessions/session-controller.state.js";
import {
  cancelCapturedSessionControllerSource,
  captureSessionControllerStop,
} from "../../../sessions/session-controller.stop.js";
import { captureWaitingRestartTurns } from "../../../sessions/session-restart-waiting-turns.js";
import { createLazyImportLoader } from "../../../shared/lazy-promise.js";
import { createAgentRunDirectAbortError } from "../../run-termination.js";
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
import { captureSubagentCommands } from "./subagent-control-commands.js";
import { createSubagentKillAcceptance } from "./subagent-control-kill-acceptance.js";
import { captureSubagentKillSources } from "./subagent-control-kill-capture.js";
import {
  createSubagentKillSettlementOwner,
  isKilledSubagentTarget,
  markSubagentRunTerminatedBestEffort,
} from "./subagent-control-kill-settlement.js";
import type {
  SubagentRunKillParams,
  SubagentKillInputSnapshot,
  SubagentRunKillResult,
} from "./subagent-control.types.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import { resolveSubagentKillTargetState } from "./subagent-registry-completion.js";
import type { captureSubagentExecution } from "./subagent-registry-execution-cleanup.js";
import { getCurrentSubagentRunOwner, subagentRuns } from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteOutcomeKnown,
  assertSubagentRegistryWriteSourceCurrent,
  SubagentRegistryWriteError,
} from "./subagent-registry-persistence.js";
import { claimSubagentRunKill, releaseSubagentRunKillClaim } from "./subagent-registry.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";

const subagentKillRuntimeLoader = createLazyImportLoader(
  () => import("./subagent-control.runtime.js"),
);

export async function mutateSubagentRunForKill(
  params: SubagentRunKillParams,
  captureExecution: () => ReturnType<typeof captureSubagentExecution>,
  stopAcceptance: {
    accepted: boolean;
    queuedOnly?: boolean;
    reconcileAdmission?: () => Promise<SubagentRunKillResult>;
  },
  captureCleanup: (capture: ReturnType<typeof captureSessionControllerStop>) => void,
): Promise<SubagentRunKillResult> {
  const { stateContext, limitClaim, limitSettlement } = params;
  let killClaim: Awaited<ReturnType<typeof claimSubagentRunKill>>;
  const currentEntry = () => getCurrentSubagentRunOwner(subagentRuns, params.entry);
  const assertKnownOutcome = () => {
    const current = currentEntry();
    assertSubagentRegistryWriteOutcomeKnown(
      [current?.runId ?? params.entry.runId],
      stateContext.admission,
    );
  };
  const assertState = () => {
    stateContext.admission.assertCurrent();
    assertKnownOutcome();
  };
  try {
    params.session.assertCurrent();
  } catch (error) {
    if (isSessionDeliveryGenerationRevokedError(error)) {
      return { killed: false, superseded: true };
    }
    throw error;
  }
  assertState();
  const targetState = () => {
    const current = currentEntry();
    return current ? resolveSubagentKillTargetState(current) : undefined;
  };
  const isCurrent = () => {
    const current = currentEntry();
    return current !== undefined && (killClaim !== undefined || params.isCurrent(current));
  };
  const assertSelectedNativeRun = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    assertKnownOutcome();
    if (!isCurrent()) {
      throw new Error("Subagent kill settlement lost its original run");
    }
  };
  const markKilledBestEffort = (suppressTaskDelivery = params.suppressTaskDelivery) => {
    const selected = currentEntry();
    return selected
      ? limitSettlement(markSubagentRunTerminatedBestEffort, {
          runId: selected.runId,
          session: params.session,
          killClaim,
          withdrawQueuedReservation: params.withdrawQueuedReservation,
          reason: "killed",
          suppressTaskDelivery,
          suppressSessionEffects: stopAcceptance.queuedOnly,
          context: stateContext,
          assertCurrent: assertSelectedNativeRun,
        })
      : Promise.resolve(0);
  };
  const killSettlement = createSubagentKillSettlementOwner({
    retirementBatch: params.retirementBatch,
    currentEntry,
    isCurrent,
    assertState,
    assertCancellationCurrent: params.cancellationControl.assertCurrent,
    targetState,
    getClaim: () => killClaim,
    session: params.session,
    stateContext,
    stopAcceptance,
    suppressTaskDelivery: params.suppressTaskDelivery,
    keepUndeliveredResults: params.keepUndeliveredResults,
    withdrawQueuedReservation: params.withdrawQueuedReservation,
  });
  const initial = currentEntry();
  if (!initial || !isCurrent()) {
    return { killed: false, superseded: true };
  }
  if (resolveSubagentKillTargetState(initial)) {
    params.onInterrupted?.();
    const retired: SubagentRunKillResult = params.suppressTaskDelivery
      ? await limitSettlement(killSettlement.retireObligations, {
          killed: false,
          targetState: targetState(),
        })
      : { killed: false };
    if (
      !retired.error &&
      currentEntry()?.endedReason === SUBAGENT_ENDED_REASON_KILLED &&
      currentEntry()?.suppressAnnounceReason !== "steer-restart"
    ) {
      await markKilledBestEffort(retired.continuationRetired ? params.suppressTaskDelivery : false);
    }
    if (!isCurrent()) {
      return { killed: false, superseded: true };
    }
    return {
      ...retired,
      targetState: targetState(),
    };
  }
  const childSessionKey = params.entry.childSessionKey;

  const resolved = params.session;
  const legacy = resolveSubagentChildAuthority(initial).status === "legacy-unverified";
  // The gateway plan owns both restart and mailbox selection. Recapturing here
  // would cancel inputs that a session Stop kept or paused.
  const gatewaySourceSelection = !legacy && params.beforeSessionKill !== undefined;
  const exactRun = legacy || params.exactRunSelection === true;
  const commands = params.commands ?? captureSubagentCommands(initial, resolved);
  const sessionId = resolved.entry?.sessionId;
  const captureSessionId = params.requiredSessionId ?? sessionId;
  const sessionLifecycleRevision = resolved.entry?.lifecycleRevision;
  const target = captureSessionTarget({
    storeScope: resolved.storePath,
    sessionKey: childSessionKey,
    agentId: resolved.agentId,
    incarnation: sessionId,
  });
  const waitingRestartTurns = captureWaitingRestartTurns(
    {
      sessionKeys: captureSessionId && !gatewaySourceSelection ? [childSessionKey] : [],
      agentId: resolved.agentId,
      storePath: resolved.physicalStorePath,
      sessionId: captureSessionId,
      runId: initial.runId,
    },
    getInProcessGatewayRequestContext()?.resolveGatewayContext ??
      getGatewayContextResolver(initial) ??
      getGatewayContextResolver(subagentRuns),
  );
  let capturedStop: ReturnType<typeof captureSessionControllerStop> | undefined;
  const capturedRuntimeRefused = () =>
    capturedStop !== undefined &&
    [
      ...capturedStop.operations,
      ...capturedStop.activeInputs.flatMap((input) => input.claim?.operation ?? []),
    ].some(
      (operation) =>
        isCurrentSessionControllerOperation(operation) &&
        !operation.result &&
        !operation.abortSignal.aborted,
    );
  let capturedQueued: SubagentKillInputSnapshot[] = [];
  let preparationResult: SubagentRunKillResult | undefined;
  let admission: "ready" | "declined" | "busy" = "ready";
  let diagnosticPhase: "prepare" | "run" = "prepare";
  const { subphaseDurationsMs, observeWait } = createLifecycleDiagnosticWaitRecorder(
    () => diagnosticPhase,
  );
  const claimSelectedRunKill = async () => {
    try {
      params.session.assertCurrent();
      let selected = currentEntry();
      for (let attempt = 0; selected && attempt < 2; attempt++) {
        const claim = await claimSubagentRunKill({
          runId: selected.runId,
          expected: params.entry,
          batch: isAgentRunPendingAdmission(selected.runId) ? undefined : params.retirementBatch,
          sessionId,
          sessionLifecycleRevision,
          suppressTaskDelivery: params.suppressTaskDelivery,
          context: stateContext,
          assertCurrent: () => {
            assertState();
            params.cancellationControl.assertCurrent();
          },
        });
        killClaim = claim;
        if (claim) {
          return;
        }
        const accepted = currentEntry();
        if (!accepted || accepted.runId === selected.runId) {
          return;
        }
        selected = accepted;
      }
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        throw error;
      }
      if (isSessionDeliveryGenerationRevokedError(error)) {
        preparationResult = { killed: false, superseded: true };
      } else {
        preparationResult = {
          killed: false,
          error: `Failed to persist subagent kill intent: ${formatErrorMessage(
            error instanceof SubagentRegistryWriteError ? error.cause : error,
          )}`,
        };
      }
    }
  };
  const releaseKillClaim = (claim: NonNullable<typeof killClaim>) => {
    const selected = currentEntry();
    return selected
      ? limitSettlement(releaseSubagentRunKillClaim, {
          runId: selected.runId,
          expected: params.entry,
          claim,
          context: stateContext,
        })
      : Promise.resolve(false);
  };
  const stillActive = async () => {
    try {
      if (killClaim && !stopAcceptance.accepted) {
        await releaseKillClaim(killClaim);
      }
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error)) {
        throw error;
      }
      return {
        killed: false,
        error: `Subagent remained active and its kill intent could not be released: ${formatErrorMessage(error)}`,
      };
    }
    return {
      killed: false,
      error: stopAcceptance.accepted
        ? "Subagent accepted cancellation but is still active; cleanup is pending."
        : "Subagent is still active; try the kill again in a moment.",
    };
  };
  const cancellationFailure = async (
    error: unknown,
  ): Promise<NonNullable<typeof preparationResult>> => {
    let reason = formatErrorMessage(error);
    if (killClaim && !stopAcceptance.accepted) {
      try {
        await releaseKillClaim(killClaim);
      } catch (releaseError) {
        if (hasSqliteWorkerOutcomeUnknown(releaseError)) {
          throw releaseError;
        }
        reason += ` Kill intent could not be released: ${formatErrorMessage(releaseError)}`;
      }
    }
    return { killed: false, error: reason };
  };
  const acceptance = createSubagentKillAcceptance({
    stopAcceptance,
    assertNativeCurrent: assertSelectedNativeRun,
    isKillOwnerCurrent: killSettlement.isCurrent,
    commands,
  });
  const cancellation = runSessionMutation({
    diagnosticLabel: "subagent-kill",
    diagnosticSubphaseDurationsMs: subphaseDurationsMs,
    requiredSessionId: params.requiredSessionId,
    scope: resolved.storePath,
    identities: [childSessionKey, sessionId],
    prepare: acceptance.prepare(async () => {
      for (
        let pending = params.cancellationControl.prepareRead?.();
        pending;
        pending = params.cancellationControl.prepareRead?.()
      ) {
        await observeWait("caller-facts", pending);
      }
      if (!isCurrent()) {
        return;
      }
      try {
        params.session.assertCurrent();
      } catch (error) {
        if (!isSessionDeliveryGenerationRevokedError(error)) {
          throw error;
        }
        preparationResult = { killed: false, superseded: true };
        return;
      }
      const captured = captureSubagentKillSources({
        target,
        entry: initial,
        exactRun,
        sessionId: captureSessionId,
        captureQueued: !gatewaySourceSelection && !exactRun,
      });
      const capturedEffects = exactRun
        ? []
        : captureSessionControllerEffects({ target, requiredSessionId: params.requiredSessionId });
      capturedStop = captured.stop;
      capturedQueued = captured.queued;
      captureCleanup(captured.cleanup);
      const capturedPreparation = captured.preparation;
      await observeWait("descendants", params.refreshDescendants());
      assertState();
      if (!legacy && params.beforeSessionKill) {
        commands?.observe(currentEntry());
      }
      const execution = captureExecution()?.execution;
      const executionAborted = () => execution?.input.abortSignal.aborted === true;
      const alreadyAborted = executionAborted();
      try {
        if (
          !legacy &&
          (await observeWait("caller-stop", Promise.resolve(params.beforeSessionKill?.()))) ===
            false
        ) {
          admission = "declined";
          return;
        }
      } finally {
        acceptance.accept(!alreadyAborted && executionAborted());
      }
      if (!isCurrent()) {
        return;
      }
      const beforeInterruption = currentEntry();
      if (!beforeInterruption) {
        return;
      }
      if (
        beforeInterruption.swarmLaunchPending !== true &&
        !resolveSubagentKillTargetState(beforeInterruption)
      ) {
        await observeWait("kill-intent", limitClaim(claimSelectedRunKill));
        if (preparationResult) {
          return;
        }
        if (killClaim) {
          if (!killSettlement.isCurrent()) {
            preparationResult = { killed: false, superseded: true };
            return;
          }
        }
      }
      assertState();
      if (!killSettlement.isCurrent()) {
        preparationResult = { killed: false, superseded: true };
        return;
      }
      if (killClaim) {
        killSettlement.assertClaimCurrent();
        acceptance.accept(waitingRestartTurns.stop());
      }
      const preparationStop = cancelCapturedSessionControllerSource(capturedPreparation, {
        assertCurrent: killSettlement.assertClaimCurrent,
        reason: createAgentRunDirectAbortError("subagent-kill"),
        cause: "subagent-kill",
        onCancelled: () => acceptance.accept(true),
      });
      acceptance.accept(preparationStop.activeCancelled > 0 && killSettlement.isCurrent());
      stopAcceptance.queuedOnly =
        exactRun &&
        preparationStop.queuedCancelled > 0 &&
        capturedStop.activeInputs.length === 0 &&
        capturedStop.operations.length === 0;
      killSettlement.assertClaimCurrent();
      captureExecution();
      commands?.observe(currentEntry());
      if (exactRun) {
        for (const owned of captured.admissions) {
          killSettlement.assertClaimCurrent();
          acceptance.accept(owned.interrupt(createAgentRunDirectAbortError("subagent-kill")));
        }
        params.onInterrupted?.();
        const drained = await observeWait(
          "admission-drain",
          acceptance.drain(
            Promise.all(captured.admissions.map((owned) => owned.released)).then(() => undefined),
            () => stopAcceptance.accepted,
          ),
        );
        admission = drained ? "ready" : "busy";
        return;
      }
      const interruption = Promise.allSettled(
        capturedEffects.map(async (owned) => {
          killSettlement.assertClaimCurrent();
          const ownsSelectedRun =
            owned.run !== undefined &&
            isSameSubagentRunOwner(subagentRuns.get(owned.run.runId), params.entry);
          try {
            const interruptedRun = owned.interrupt(
              createAgentRunDirectAbortError("subagent-kill"),
            )?.run;
            acceptance.accept(interruptedRun !== undefined && ownsSelectedRun);
          } finally {
            await owned.released;
          }
        }),
      ).then((results) => throwIfSettledRejected(results, "Subagent admission cleanup failed"));
      params.onInterrupted?.();
      const released = await observeWait(
        "admission-drain",
        acceptance.drain(interruption, () => stopAcceptance.accepted),
      );
      admission = released ? "ready" : "busy";
      const afterInterruption = currentEntry();
      if (
        released &&
        params.beforeSessionKill &&
        afterInterruption?.swarmLaunchPending === true &&
        !resolveSubagentKillTargetState(afterInterruption) &&
        isCurrent()
      ) {
        await observeWait("kill-intent", limitClaim(claimSelectedRunKill));
      }
    }),
    run: async (): Promise<Awaited<ReturnType<typeof mutateSubagentRunForKill>>> => {
      diagnosticPhase = "run";
      if (preparationResult) {
        return preparationResult;
      }
      if (acceptance.preparationFailed) {
        return killClaim
          ? await observeWait(
              "registry-settlement",
              limitSettlement(killSettlement.settle, killClaim),
            )
          : { killed: false };
      }
      switch (admission) {
        case "ready":
          break;
        case "declined":
          return { killed: false, declined: true as const };
        case "busy":
          if (!stopAcceptance.accepted || !killClaim) {
            return stillActive();
          }
          stopAcceptance.reconcileAdmission = async () => {
            assertState();
            const terminal = targetState();
            if (
              acceptance.admissionReleased &&
              !capturedRuntimeRefused() &&
              killSettlement.isCurrent() &&
              isKilledSubagentTarget(terminal)
            ) {
              await markKilledBestEffort();
              return limitSettlement(killSettlement.retireObligations, {
                killed: true,
                targetState: terminal,
              });
            }
            return stillActive();
          };
          return { killed: false };
      }
      let readFailure: { error: unknown } | undefined;
      try {
        for (
          let pending = params.cancellationControl.prepareRead?.();
          pending;
          pending = params.cancellationControl.prepareRead?.()
        ) {
          await observeWait("caller-facts", pending);
        }
      } catch (error) {
        if (hasSqliteWorkerOutcomeUnknown(error)) {
          throw error;
        }
        if (!stopAcceptance.accepted) {
          return cancellationFailure(error);
        }
        readFailure = { error };
      }
      if (!isCurrent()) {
        return { killed: false, superseded: true };
      }
      if (!readFailure) {
        await observeWait("descendants", params.refreshDescendants());
      }
      if (!isCurrent()) {
        return { killed: false, superseded: true };
      }
      const targetStateAfterAdmission = targetState();
      if (targetStateAfterAdmission) {
        const killedTarget = isKilledSubagentTarget(targetStateAfterAdmission);
        const claimedCurrentKill = killClaim !== undefined && killSettlement.isCurrent();
        if (killedTarget && (!killClaim || claimedCurrentKill)) {
          await observeWait("registry-settlement", markKilledBestEffort());
        }
        return await observeWait(
          "registry-retirement",
          limitSettlement(killSettlement.retireObligations, {
            killed: killedTarget && claimedCurrentKill,
            targetState: targetStateAfterAdmission,
            ...(readFailure ? { error: formatErrorMessage(readFailure.error) } : {}),
          }),
        );
      }
      if (!killClaim) {
        await observeWait("kill-intent", limitClaim(claimSelectedRunKill));
        if (preparationResult) {
          return preparationResult;
        }
      }
      if (!killClaim) {
        return { killed: false, superseded: true };
      }
      const claimedKill = killClaim;
      try {
        if (readFailure) {
          const settled: Awaited<ReturnType<typeof mutateSubagentRunForKill>> = await observeWait(
            "registry-settlement",
            limitSettlement(killSettlement.settle, claimedKill),
          );
          return {
            ...settled,
            error: [settled.error, formatErrorMessage(readFailure.error)].filter(Boolean).join(" "),
          };
        }
        let runtime: Awaited<ReturnType<typeof subagentKillRuntimeLoader.load>>;
        try {
          runtime = await observeWait("runtime-load", subagentKillRuntimeLoader.load());
        } catch (error) {
          if (hasSqliteWorkerOutcomeUnknown(error)) {
            throw error;
          }
          return cancellationFailure(error);
        }
        const active = capturedStop?.operations.some((operation) => !operation.result) === true;
        if (!killSettlement.isCurrent()) {
          return { killed: false, superseded: true };
        }
        commands?.observe(currentEntry());
        const stopped = capturedStop
          ? cancelCapturedSessionControllerSource(capturedStop, {
              assertCurrent: killSettlement.assertClaimCurrent,
              reason: createAgentRunDirectAbortError("subagent-kill"),
              cause: "subagent-kill",
              onCancelled: () => acceptance.accept(true),
            })
          : undefined;
        acceptance.accept((stopped?.activeCancelled ?? 0) > 0);
        if (exactRun) {
          stopAcceptance.queuedOnly ||=
            (stopped?.queuedCancelled ?? 0) > 0 && stopped?.activeCancelled === 0;
          acceptance.accept((stopped?.queuedCancelled ?? 0) > 0);
          if (!stopAcceptance.accepted && commands) {
            acceptance.accept(commands.cancel(killSettlement.assertClaimCurrent));
          }
        }
        const noControllerRecord = !capturedStop?.inputs.length && !capturedStop?.operations.length;
        const refused = capturedRuntimeRefused();
        if (!killSettlement.isCurrent()) {
          return { killed: false, superseded: true };
        }
        const selected = capturedQueued
          .filter(
            ({ input, source, target: sourceTarget, mailbox }) =>
              !input.claim &&
              input.source === source &&
              input.target === sourceTarget &&
              input.mailbox === mailbox,
          )
          .map(({ input }) => input);
        if (!gatewaySourceSelection && !exactRun) {
          runtime.clearSessionQueues(
            [childSessionKey, sessionId],
            "subagent-kill",
            target,
            selected,
            killSettlement.assertClaimCurrent,
          );
        }
        if (refused || (active && !stopAcceptance.accepted)) {
          return stillActive();
        }
        const settledTarget = targetState();
        if (settledTarget) {
          const killedTarget = isKilledSubagentTarget(settledTarget);
          if (killedTarget) {
            await observeWait("registry-settlement", markKilledBestEffort());
          } else {
            try {
              await releaseKillClaim(killClaim);
            } catch (error) {
              if (hasSqliteWorkerOutcomeUnknown(error)) {
                throw error;
              }
              return {
                killed: false,
                targetState: settledTarget,
                error: `Completed subagent kill intent could not be released: ${formatErrorMessage(error)}`,
              };
            }
          }
          return await observeWait(
            "registry-retirement",
            limitSettlement(killSettlement.retireObligations, {
              killed: killedTarget,
              targetState: settledTarget,
            }),
          );
        }
        const settled = await observeWait(
          "registry-settlement",
          limitSettlement(killSettlement.settle, claimedKill),
        );
        return noControllerRecord ? { ...settled, reason: "no_controller_record" } : settled;
      } catch (error) {
        if (hasSqliteWorkerOutcomeUnknown(error)) {
          throw error;
        }
        return { killed: false, error: formatErrorMessage(error) };
      }
    },
    finalize: async () => {
      if (killClaim && killSettlement.ownsIntent(currentEntry(), killClaim)) {
        params.withdrawQueuedReservation();
      }
    },
  });
  const result = await acceptance.finish(cancellation, {
    settleCommands: params.commands === undefined,
  });
  try {
    if (
      !(await waitForSessionControllerSettlement(
        waitingRestartTurns.settle(),
        SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
      ))
    ) {
      throw new Error("Subagent restart recovery cancellation is still pending.");
    }
  } catch (error) {
    return {
      ...result,
      error: [result.error, formatErrorMessage(error)].filter(Boolean).join(" "),
    };
  }
  return result;
}
