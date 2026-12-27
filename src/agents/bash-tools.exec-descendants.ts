import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { logWarn } from "../logger.js";
import { redactToolPayloadText } from "../logging/redact.js";
import type { ManagedRun } from "../process/supervisor/index.js";
import { registerSandboxStop, type StopOutcome } from "../process/supervisor/released-processes.js";
import type { ProcessExtinctionResult } from "../process/supervisor/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { adoptExecSurvivors, adoptSandboxGroup } from "./bash-process-adopted.js";
import { appendOutput, type ProcessSession } from "./bash-process-registry.js";
import { joinExecFailureOutput, type ExecProcessOutcome } from "./bash-tools.exec-output.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";

const UNCONFIRMED_DESCENDANT_CLEANUP_NOTE =
  "OpenClaw could not confirm that every process started by this command stopped; a detached process (such as a daemon or tmux server) may still be running. Use background: true for long-running services.";

function withNote(
  session: ProcessSession,
  outcome: ExecProcessOutcome,
  warnings: string[],
  note: string,
): ExecProcessOutcome {
  if (!session.backgrounded) {
    warnings.push(note);
    return outcome;
  }
  appendOutput(session, "stderr", `\n${note}\n`);
  return { ...outcome, aggregated: joinExecFailureOutput(outcome.aggregated, note) };
}

export async function settleSandboxDescendants(
  session: ProcessSession,
  outcome: ExecProcessOutcome,
  warnings: string[],
  probe: () => Promise<boolean>,
  terminate: () => Promise<void>,
  stopParent: () => Promise<StopOutcome>,
  handOff: () => (() => void) | undefined,
  processToolAvailable: boolean,
): Promise<ExecProcessOutcome> {
  const settled = createDeferredCore();
  const unregister = registerSandboxStop(async () => {
    const result = await stopParent();
    if (result.status === "uncertain") {
      await settled.promise;
    }
    return result;
  });
  try {
    let uncertain = false;
    try {
      if (!(await probe())) {
        return outcome;
      }
    } catch {
      uncertain = true;
    }
    if (session.requestCancelled || session.cancellationRequested) {
      if ((await stopParent()).status === "stopped") {
        return outcome;
      }
      // Keep a retryable process handle when parent cleanup could not confirm extinction.
      uncertain = true;
    }
    const group = adoptSandboxGroup(session, probe, terminate, handOff());
    const note = uncertain
      ? "Sandbox processes may still be running"
      : "Sandbox processes still running";
    return withNote(
      session,
      outcome,
      warnings,
      processToolAvailable
        ? `${note} as session ${group.id}. Use process kill ${group.id} to stop them.`
        : `${note} as session ${group.id}. Use Stop on the current request to stop them.`,
    );
  } finally {
    unregister();
    settled.resolve();
  }
}

export async function settleHostExecDescendants(
  session: ProcessSession,
  managedRun: ManagedRun,
  outcome: ExecProcessOutcome,
  warnings: string[],
  revokeEgress?: () => void,
): Promise<ExecProcessOutcome> {
  const handsOff =
    managedRun.releasesOnRootExit === true &&
    !session.requestCancelled &&
    (outcome.exitReason === "exit" || outcome.exitReason === "signal");
  if (!handsOff) {
    revokeEgress?.();
    managedRun.cancel();
  }
  let finalOutcome = outcome;
  let extinction: ProcessExtinctionResult | undefined;
  try {
    extinction = await managedRun.waitForExtinction?.();
  } catch (error) {
    revokeEgress?.();
    if (outcome.status !== "completed" || session.requestCancelled) {
      throw error;
    }
    session.cleanupUncertain = true;
    recordAgentCleanupFailure();
    logWarn(
      `exec: descendant cleanup after completion was not confirmed (${redactToolPayloadText(formatErrorMessage(error))}).`,
    );
    finalOutcome = withNote(session, outcome, warnings, UNCONFIRMED_DESCENDANT_CLEANUP_NOTE);
  }
  session.cleanupUncertain ||= extinction?.status === "uncertain";
  if (extinction?.status === "released" && extinction.survivors.length > 0) {
    const lines = adoptExecSurvivors(session, extinction.survivors, revokeEgress);
    if (lines.length > 0) {
      finalOutcome = withNote(session, finalOutcome, warnings, lines.join("\n"));
    }
  } else {
    revokeEgress?.();
  }
  if (session.requestCancelled && session.cleanupUncertain) {
    throw new Error("Command descendant cleanup could not be confirmed");
  }
  return finalOutcome;
}
