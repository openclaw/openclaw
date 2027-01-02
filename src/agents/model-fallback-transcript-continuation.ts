import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { TranscriptContinuationUnsupportedError } from "./model-fallback-transcript-error.js";

export { TranscriptContinuationUnsupportedError };

export function assertModelFallbackTranscriptContinuable(runId: string, runtime: string): void {
  if (getAgentRunContext(runId)?.transcriptContinuation) {
    throw new TranscriptContinuationUnsupportedError(runtime);
  }
}
