import { formatErrorMessage } from "../../infra/errors.js";
/**
 * Carries the progress a CLI turn reported before an error result ended it.
 *
 * Claude CLI narrates between tool calls ("server bought", "repo created").
 * When the turn then fails (for example on a usage limit), the error replaces
 * the reply and the narration used to vanish from session history, leaving the
 * user with only the error. The failure path reads this to record it.
 */
import type { CliOutput } from "../cli-output-contracts.js";
import { cliFailedProgressItemId } from "./assistant-identity.js";
import { persistCliAssistantTranscript } from "./cli-run-transcript.js";
import type { RunCliAgentParams } from "./types.js";

const failedTurnProgress = new WeakMap<object, string>();

/** Attaches streamed progress text from a failed attempt to its error. */
export function attachCliFailedTurnProgress<T>(
  error: T,
  output: Pick<CliOutput, "failedTurnProgressText"> | null | undefined,
): T {
  const text = output?.failedTurnProgressText?.trim();
  if (text && error && typeof error === "object") {
    failedTurnProgress.set(error, text);
  }
  return error;
}

/** Reads progress text a failed CLI attempt streamed before its error. */
export function getCliFailedTurnProgress(error: unknown): string | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  return failedTurnProgress.get(error);
}

/** Transcript text for a failed attempt's progress: what was reported, then why it stopped. */
export function formatCliFailedTurnProgress(progressText: string, errorMessage: string): string {
  const reason = errorMessage.trim().split("\n")[0]?.trim();
  return reason
    ? `${progressText}\n\n[Turn interrupted before a final reply: ${reason}]`
    : `${progressText}\n\n[Turn interrupted before a final reply.]`;
}

/**
 * Records a failed attempt's streamed progress as an aborted assistant row, so
 * history shows what was done before the error instead of the error alone.
 * Runs only from CLI recovery, which starts after the user turn was admitted.
 */
export async function persistCliFailedTurnProgress(
  runParams: RunCliAgentParams,
  modelId: string,
  error: unknown,
): Promise<void> {
  const progressText = getCliFailedTurnProgress(error);
  if (!progressText) {
    return;
  }
  await persistCliAssistantTranscript({
    runParams,
    text: formatCliFailedTurnProgress(progressText, formatErrorMessage(error)),
    modelId,
    stopReason: "aborted",
    idempotencyKey: cliFailedProgressItemId(runParams.runId, modelId),
  });
}
