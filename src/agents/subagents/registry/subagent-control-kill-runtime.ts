import { isSessionDeliveryGenerationRevokedError } from "../../../config/sessions/session-delivery-generation.js";
import { throwIfSettledRejected } from "../../../infra/error-graph-internal.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { createLifecycleDiagnosticWaitRecorder } from "../../../sessions/session-controller.lifecycle-diagnostics.js";
import { captureSessionControllerEffects } from "../../../sessions/session-controller.lifecycle-work.js";
import {
  runSessionMutation,
  captureSessionTarget,
} from "../../../sessions/session-controller.lifecycle.js";
import { isCurrentSessionControllerOperation } from "../../../sessions/session-controller.state.js";
import {
  cancelCapturedSessionControllerSource,
  captureSessionControllerStop,
} from "../../../sessions/session-controller.stop.js";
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
import {
  claimSubagentRunKill,
  releaseSubagentRunKillClaim,
  retireSubagentObligations,
} from "./subagent-registry.js";
import { isSubagentPaused } from "./subagent-requester-turn-custody.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";

const subagentKillRuntimeLoader = createLazyImportLoader(
  () => import("./subagent-control.runtime.js"),
);

export async function mutateSubagentRunForKill(
  params: SubagentRunKillParams,
  captureExecution: () => ReturnType<typeof captureSubagentExecution>,
  stopAcceptance: { accepted: boolean; queuedOnly?: boolean },
  captureCleanup: (capture: ReturnType<typeof captureSessionControllerStop>) => void,
): Promise<SubagentRunKillResult> {
  const { stateContext } = params;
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
  const markKilledBestEffort = () => {
    const selected = currentEntry();
    return selected
      ? markSubagentRunTerminatedBestEffort({
          runId: selected.runId,
          session: params.session,
          killClaim,
          withdrawQueuedReservation: params.withdrawQueuedReservation,
          reason: "killed",
          suppressTaskDelivery: params.suppressTaskDelivery,
          suppressSessionEffects: stopAcceptance.queuedOnly,
          context: stateContext,
          assertCurrent: assertSelectedNativeRun,
        })
      : Promise.resolve(0);
  };
  const initial = currentEntry();
  if (!initial || !isCurrent()) {
    return { killed: false, superseded: true };
  }
  // A killed child must not be resurrected by its pending automatic rate-limit resume.
  await cancelChildRateLimitResume({
    agentId: params.session.agentId,
    sessionKey: params.entry.childSessionKey,
    storePath: params.session.storePath,
  });
  if (resolveSubagentKillTargetState(initial)) {
    let continuationRetired = false;
    if (params.suppressTaskDelivery) {
      await retireSubagentObligations(
        initial,
        () => {
          params.cancellationControl.assertCurrent();
          if (!isCurrent()) {
            throw new Error("Subagent ownership changed during cancellation; retry.");
          }
        },
        { requesterNotified: params.suppressTaskDelivery },
      );
      continuationRetired =
        initial.requesterSettleWake !== undefined &&
        initial.execution.status === "terminal" &&
        !isSubagentPaused(initial);
      if (continuationRetired) {
        // Retirement can remove the row before the caller joins cancellation.
        params.onCancelled?.(initial);
      }
    }
    if (
      currentEntry()?.endedReason === SUBAGENT_ENDED_REASON_KILLED &&
      currentEntry()?.suppressAnnounceReason !== "steer-restart"
    ) {
      await markKilledBestEffort();
    }
    if (!isCurrent()) {
      return { killed: false, superseded: true };
    }
    return {
      killed: false,
      targetState: targetState(),
      ...(continuationRetired ? { continuationRetired: true as const } : {}),
    };
  }
  const childSessionKey = params.entry.childSessionKey;
  const gatewaySourceSelection =
    params.requiredSessionId !== undefined && params.beforeSessionKill !== undefined;
  const resolved = params.session;
  const legacy = resolveSubagentChildAuthority(initial).status === "legacy-unverified";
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
      // This admission binds the claim to the prepared incarnation before persistence yields.
      params.session.assertCurrent();
      let selected = currentEntry();
      for (let attempt = 0; selected && attempt < 2; attempt++) {
        const claim = await claimSubagentRunKill({
          runId: selected.runId,
          expected: params.entry,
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
        // Only the same owner's acknowledged queued-to-running rekey can reselect admission.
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
      ? releaseSubagentRunKillClaim({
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
  const killSettlement = createSubagentKillSettlementOwner({
    currentEntry,
    isCurrent,
    assertState,
    targetState,
    getClaim: () => killClaim,
    session: params.session,
    stateContext,
    stopAcceptance,
    suppressTaskDelivery: params.suppressTaskDelivery,
    withdrawQueuedReservation: params.withdrawQueuedReservation,
  });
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
      // The mutation may have queued behind a reset; never capture its replacement's work.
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
      // Admissions can release scheduler capacity synchronously when interrupted.
      await observeWait("descendants", params.refreshDescendants());
      assertState();
      // The session fence is active before resolving/signaling other owners.
      // A refused full-session Stop must not interrupt their admissions or this collector.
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
        // A caller hook can accept this exact abort before refusing or throwing.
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
        // Active completion must see cancellation before admission interruption.
        // Pending launch/recovery owners first need the drain to commit their identity.
        await observeWait("kill-intent", claimSelectedRunKill());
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
      // Withdraw exact queued inputs and unbound preparation before draining admission;
      // active execution still follows the admission-then-abort sequence below.
      const preparationStop = cancelCapturedSessionControllerSource(capturedPreparation, {
        assertCurrent: killSettlement.assertClaimCurrent,
        reason: createAgentRunDirectAbortError(),
        onCancelled: () => acceptance.accept(true),
      });
      acceptance.accept(preparationStop.activeCancelled > 0 && killSettlement.isCurrent());
      stopAcceptance.queuedOnly =
        exactRun &&
        preparationStop.queuedCancelled > 0 &&
        capturedStop.activeInputs.length === 0 &&
        capturedStop.operations.length === 0;
      killSettlement.assertClaimCurrent();
      // Retain a late-admitted execution before interruption can retire its binding.
      captureExecution();
      commands?.observe(currentEntry());
      // Exact cancellation must not interrupt another run's admission or queued input.
      if (exactRun) {
        for (const owned of captured.admissions) {
          killSettlement.assertClaimCurrent();
          acceptance.accept(owned.interrupt(createAgentRunDirectAbortError()));
        }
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
          // Capture registry ownership before the interrupt callback can retire its row.
          const ownsSelectedRun =
            owned.run !== undefined &&
            isSameSubagentRunOwner(subagentRuns.get(owned.run.runId), params.entry);
          try {
            const interruptedRun = owned.interrupt(createAgentRunDirectAbortError())?.run;
            acceptance.accept(interruptedRun !== undefined && ownsSelectedRun);
          } finally {
            await owned.released;
          }
        }),
      ).then((results) => throwIfSettledRejected(results, "Subagent admission cleanup failed"));
      const released = await observeWait(
        "admission-drain",
        acceptance.drain(interruption, () => stopAcceptance.accepted),
      );
      admission = released ? "ready" : "busy";
      // Native preaccept cancellation first returns its recorded abort outcome.
      // Claim before another worker read lets that response adopt the queued row.
      const afterInterruption = currentEntry();
      if (
        released &&
        params.beforeSessionKill &&
        afterInterruption?.swarmLaunchPending === true &&
        !resolveSubagentKillTargetState(afterInterruption) &&
        isCurrent()
      ) {
        await observeWait("kill-intent", claimSelectedRunKill());
      }
    }),
    run: async (): Promise<Awaited<ReturnType<typeof mutateSubagentRunForKill>>> => {
      diagnosticPhase = "run";
      if (preparationResult) {
        return preparationResult;
      }
      if (acceptance.preparationFailed) {
        return killClaim
          ? await observeWait("registry-settlement", killSettlement.settle(killClaim))
          : { killed: false };
      }
      switch (admission) {
        case "ready":
          break;
        case "declined":
          return { killed: false, declined: true as const };
        case "busy":
          return stillActive();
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
          killSettlement.retireObligations({
            killed: killedTarget && claimedCurrentKill,
            targetState: targetStateAfterAdmission,
            ...(readFailure ? { error: formatErrorMessage(readFailure.error) } : {}),
          }),
        );
      }
      if (!killClaim) {
        await observeWait("kill-intent", claimSelectedRunKill());
        if (preparationResult) {
          return preparationResult;
        }
      }
      if (!killClaim) {
        return {
          killed: false,
          superseded: true,
        };
      }
      const claimedKill = killClaim;
      try {
        if (readFailure) {
          // Missing caller facts fence new effects, but the exact claim still owns settlement.
          const settled: Awaited<ReturnType<typeof mutateSubagentRunForKill>> = await observeWait(
            "registry-settlement",
            killSettlement.settle(claimedKill),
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
              reason: createAgentRunDirectAbortError(),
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
        // Without a captured controller record nothing is cancelled here; the kill
        // settles registry state alone and never re-selects a turn by session ID.
        const noControllerRecord = !capturedStop?.inputs.length && !capturedStop?.operations.length;
        // Native cancellation is a request. Only the captured producer can settle its raw work;
        // a producer that ignores it must not hold the caller's Stop past the drain bound.
        const refused = capturedRuntimeRefused();
        if (!killSettlement.isCurrent()) {
          return { killed: false, superseded: true };
        }
        // Narrow Gateway Stop already cancelled its captured authorized sources.
        // Rediscovering key-wide queues here would include preserved incarnations.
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
            killSettlement.retireObligations({
              killed: killedTarget,
              targetState: settledTarget,
            }),
          );
        }
        const settled = await observeWait(
          "registry-settlement",
          killSettlement.settle(claimedKill),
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
      // Preparation now owns the claim, including failed drains and persistence.
      // Only its exact retained claim may withdraw the captured reservation.
      if (killClaim && killSettlement.ownsIntent(currentEntry(), killClaim)) {
        params.withdrawQueuedReservation();
      }
    },
  });
  return await acceptance.finish(cancellation, { settleCommands: params.commands === undefined });
}

export async function cancelChildRateLimitResume(target: {
  agentId: string;
  sessionKey: string;
  storePath: string;
}): Promise<void> {
  try {
    const runtime = await import("../../../gateway/rate-limit-resume-runtime.js");
    if (runtime.isRateLimitResumeRuntimeActive()) {
      await runtime.cancelRateLimitResumeForSession(target);
    }
  } catch {
    // Firing re-checks the run's kill intent and the record under the session writer.
  }
}
