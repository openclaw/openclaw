import { TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE } from "../../packages/agent-core/src/errors.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";

/** Rejects a runtime that would resubmit a turn whose tools already ran. */
export class TranscriptContinuationUnsupportedError extends Error {
  readonly code = TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE;

  constructor(runtime: string) {
    super(
      `The ${runtime} runtime cannot continue this turn after its completed tool calls, and resending the request could repeat them.`,
    );
    this.name = "TranscriptContinuationUnsupportedError";
  }
}

/** Runtimes that only accept a new turn must refuse a run handed off in continuation mode. */
export function assertModelFallbackTranscriptContinuable(runId: string, runtime: string): void {
  if (getAgentRunContext(runId)?.transcriptContinuation) {
    throw new TranscriptContinuationUnsupportedError(runtime);
  }
}
