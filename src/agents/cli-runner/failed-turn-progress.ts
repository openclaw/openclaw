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

/**
 * Progress recorded per run, so the failure reply can include it even when a
 * later fallback attempt (often failing instantly on the same limit) is the
 * error that reaches the reply layer. Bounded: entries of runs that recovered
 * are never taken and age out.
 */
const MAX_RUN_PROGRESS_ENTRIES = 64;
const runFailedTurnProgress = new Map<string, string[]>();

/** Records one failed attempt's progress under its run. */
export function recordCliRunFailedTurnProgress(runId: string, text: string): void {
  const existing = runFailedTurnProgress.get(runId);
  runFailedTurnProgress.delete(runId);
  runFailedTurnProgress.set(runId, existing ? [...existing, text] : [text]);
  while (runFailedTurnProgress.size > MAX_RUN_PROGRESS_ENTRIES) {
    const oldest = runFailedTurnProgress.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    runFailedTurnProgress.delete(oldest);
  }
}

/** Takes (and forgets) the progress every failed CLI attempt of a run streamed. */
export function takeCliRunFailedTurnProgress(runId: string | undefined): string | undefined {
  if (!runId) {
    return undefined;
  }
  const texts = runFailedTurnProgress.get(runId);
  runFailedTurnProgress.delete(runId);
  const joined = texts?.join("\n\n").trim();
  return joined || undefined;
}

/** Reply text for a failed turn: what was already done, then the failure notice. */
export function prependCliFailedTurnProgress(progressText: string, failureText: string): string {
  const notice = failureText.trim();
  const block = `Progress before the turn was interrupted:\n${progressText.trim()}`;
  return notice ? `${block}\n\n${notice}` : block;
}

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
  recordCliRunFailedTurnProgress(runParams.runId, progressText);
  await persistCliAssistantTranscript({
    runParams,
    text: formatCliFailedTurnProgress(progressText, formatErrorMessage(error)),
    modelId,
    stopReason: "aborted",
    idempotencyKey: cliFailedProgressItemId(runParams.runId, modelId),
  });
}
