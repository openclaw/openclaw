import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { logWarn } from "../logger.js";
import { redactToolPayloadText } from "../logging/redact.js";
import type { ManagedRun } from "../process/supervisor/index.js";
import type { StopOutcome } from "../process/supervisor/released-processes.js";
import type { ProcessExtinctionResult } from "../process/supervisor/types.js";
import { adoptExecSurvivors, adoptSandboxGroup } from "./bash-process-adopted.js";
import { appendOutput, type ProcessSession } from "./bash-process-registry.js";
import { joinExecFailureOutput, type ExecProcessOutcome } from "./bash-tools.exec-output.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";
import { SandboxScanUnavailableError } from "./sandbox/process-cleanup.js";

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
  earlyStopFailed: boolean,
  stopParent: () => Promise<StopOutcome>,
  handOff: () => (() => void) | undefined,
  onSettled: (result: "stopped" | (() => Promise<StopOutcome>)) => void,
  processToolAvailable: boolean,
  onScanUnavailable: () => void,
): Promise<ExecProcessOutcome> {
  let uncertain = earlyStopFailed;
  try {
    if (!(await probe())) {
      // Stop may have started during this probe, after earlyStopFailed was sampled.
      onSettled("stopped");
      return outcome;
    }
  } catch (error) {
    if (error instanceof SandboxScanUnavailableError) {
      // A permanent capability gap cannot be resolved by polling the same backend.
      // Do not acknowledge any failed Stop: its result remains with the launcher.
      onScanUnavailable();
      return withNote(
        session,
        outcome,
        warnings,
        "Sandbox child tracking unavailable: the image needs tr and grep. Inspect the sandbox manually for remaining processes.",
      );
    }
    uncertain = true;
  }
  if (!earlyStopFailed && (session.requestCancelled || session.cancellationRequested)) {
    if ((await stopParent()).status === "stopped") {
      return outcome;
    }
    // Keep a retryable process handle when parent cleanup could not confirm extinction.
    uncertain = true;
  }
  const group = adoptSandboxGroup(session, probe, terminate, handOff());
  group.cleanupUncertain = uncertain;
  onSettled(group.adopted!.stop);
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
