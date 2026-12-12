import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { logWarn } from "../logger.js";
import { redactToolPayloadText } from "../logging/redact.js";
import type { ManagedRun } from "../process/supervisor/index.js";
import type { ProcessExtinctionResult } from "../process/supervisor/types.js";
import { adoptExecSurvivors } from "./bash-process-adopted.js";
import { appendOutput, type ProcessSession } from "./bash-process-registry.js";
import {
  buildExecRuntimeErrorOutcome,
  joinExecFailureOutput,
  type ExecProcessOutcome,
} from "./bash-tools.exec-output.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";

const UNCONFIRMED_DESCENDANT_CLEANUP_NOTE =
  "OpenClaw could not confirm that every process started by this command stopped; a detached process (such as a daemon or tmux server) may still be running. Use background: true for long-running services.";

/**
 * A foreground result reports OpenClaw's note as a warning, so the output a
 * program parses stays exactly what the command wrote. A backgrounded command
 * returned its tool result already; only its log and follow-up can still say it.
 */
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

/**
 * Foreground ends when the root exits. A normal exit hands off what the command
 * left running (`&`, nohup, setsid, daemons) and names it in the result. Every
 * other outcome, and strict scopes without hand-off, still stop the whole tree.
 */
export async function settleHostExecDescendants(
  session: ProcessSession,
  managedRun: ManagedRun,
  outcome: ExecProcessOutcome,
  warnings: string[],
): Promise<ExecProcessOutcome> {
  const handsOff =
    managedRun.releasesOnRootExit === true &&
    !session.requestCancelled &&
    (outcome.exitReason === "exit" || outcome.exitReason === "signal");
  if (!handsOff) {
    managedRun.cancel();
  }
  let finalOutcome = outcome;
  let extinction: ProcessExtinctionResult | undefined;
  try {
    if (handsOff && managedRun.waitForSurvivors) {
      const survivors = await managedRun.waitForSurvivors();
      if (survivors) {
        const lines = adoptExecSurvivors(session, survivors, managedRun);
        if (lines.length > 0) {
          finalOutcome = withNote(session, finalOutcome, warnings, lines.join("\n"));
        }
        if (!session.requestCancelled) {
          return finalOutcome;
        }
        managedRun.cancel();
      }
    }
    if (managedRun.waitForSurvivors && managedRun.waitForStop) {
      if (!session.requestCleanup) {
        adoptExecSurvivors(session, [], managedRun);
      }
      const stopped = await session.requestCleanup!.stop();
      if (stopped.status === "uncertain") {
        recordAgentCleanupFailure();
        const detail = `Command descendant cleanup could not be confirmed: ${redactToolPayloadText(stopped.reason)}`;
        const aggregated = session.aggregated.trim();
        return finalOutcome.status === "completed"
          ? buildExecRuntimeErrorOutcome({
              error: detail,
              aggregated,
              durationMs: finalOutcome.durationMs,
            })
          : {
              ...finalOutcome,
              aggregated,
              message: joinExecFailureOutput(finalOutcome.message, detail),
              reason: joinExecFailureOutput(finalOutcome.reason, detail),
            };
      }
      return finalOutcome;
    }
    extinction = await managedRun.waitForExtinction?.();
  } catch (error) {
    if (outcome.status !== "completed" || session.requestCancelled) {
      throw error;
    }
    // The observed exit stays the result. A descendant that left the owned
    // group (e.g. a daemonized tmux server) only leaves cleanup unconfirmed.
    session.cleanupUncertain = true;
    recordAgentCleanupFailure();
    logWarn(
      `exec: descendant cleanup after completion was not confirmed (${redactToolPayloadText(formatErrorMessage(error))}).`,
    );
    finalOutcome = withNote(session, outcome, warnings, UNCONFIRMED_DESCENDANT_CLEANUP_NOTE);
  }
  session.cleanupUncertain ||= extinction?.status === "uncertain";
  if (extinction?.status === "released" && extinction.survivors.length > 0) {
    const lines = adoptExecSurvivors(session, extinction.survivors);
    if (lines.length > 0) {
      finalOutcome = withNote(session, finalOutcome, warnings, lines.join("\n"));
    }
  }
  if (session.requestCancelled && session.cleanupUncertain) {
    throw new Error("Command descendant cleanup could not be confirmed");
  }
  return finalOutcome;
}
