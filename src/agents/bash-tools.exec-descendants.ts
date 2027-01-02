import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { readExecRequestOwners } from "../infra/exec-request-context.js";
import { logWarn } from "../logger.js";
import { redactToolPayloadText } from "../logging/redact.js";
import type { ManagedRun } from "../process/supervisor/index.js";
import type { ProcessExtinctionResult } from "../process/supervisor/types.js";
import { adoptExecSurvivors } from "./bash-process-adopted.js";
import { appendOutput, type ProcessSession } from "./bash-process-registry.js";
import { joinExecFailureOutput, type ExecProcessOutcome } from "./bash-tools.exec-output.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";

const UNCONFIRMED_DESCENDANT_CLEANUP_NOTE =
  "OpenClaw could not confirm that every process started by this command stopped; a detached process (such as a daemon or tmux server) may still be running. Use background: true for long-running services.";

const UNCHECKED_SANDBOX_NOTE =
  "OpenClaw could not check whether this command left processes running in the sandbox. They may still be running.";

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
  sandbox: {
    probe: () => Promise<boolean | undefined>;
    stopRequested: () => boolean;
    stop: () => void;
    adopt: () => ProcessSession;
  },
  processToolAvailable: boolean,
): Promise<ExecProcessOutcome> {
  let group: ProcessSession;
  try {
    const running = await sandbox.probe();
    if (running === false) {
      return outcome;
    }
    if (sandbox.stopRequested()) {
      sandbox.stop();
      return outcome;
    }
    if (running === undefined) {
      return outcome;
    }
    group = sandbox.adopt();
  } catch (error) {
    if (sandbox.stopRequested()) {
      sandbox.stop();
      return outcome;
    }
    for (const owner of readExecRequestOwners(session) ?? []) {
      owner.cleanupUncertain = true;
    }
    recordAgentCleanupFailure();
    logWarn(
      `exec: sandbox processes could not be checked after completion (${redactToolPayloadText(formatErrorMessage(error))}).`,
    );
    return withNote(session, outcome, warnings, UNCHECKED_SANDBOX_NOTE);
  }
  return withNote(
    session,
    outcome,
    warnings,
    `Sandbox processes still running as session ${group.id}. Use ${
      processToolAvailable ? `process kill ${group.id}` : "Stop on the current request"
    } to stop them.`,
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
