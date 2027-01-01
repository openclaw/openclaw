import { isCompletionReportInputProvenance } from "../../sessions/input-provenance.js";
import { LiveSessionModelSwitchError } from "../live-model-switch.js";
import { PreparedModelRuntimeOwnerNotPublishedError } from "../prepared-model-runtime.errors.js";
import type { RunEmbeddedAgentAttemptParams } from "./run-embedded-attempt.types.js";

export function shouldReportPreStartFailure(
  params: Pick<RunEmbeddedAgentAttemptParams, "opts" | "suppressVisibleSessionEffects">,
  err: unknown,
): boolean {
  return (
    !(err instanceof LiveSessionModelSwitchError) &&
    (isCompletionReportInputProvenance(params.opts.inputProvenance) ||
      (err instanceof PreparedModelRuntimeOwnerNotPublishedError && err.admissionBlocked)) &&
    params.opts.deliver === true &&
    !params.suppressVisibleSessionEffects
  );
}

export function markRunNeverStarted(err: unknown, abortSignal: AbortSignal | undefined): void {
  if (!abortSignal?.aborted && err instanceof Error && Object.isExtensible(err)) {
    Object.assign(err, { providerStarted: false });
  }
}
