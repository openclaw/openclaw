import type { AgentMessage } from "../../types.js";

export const OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER = "openclaw" as const;

export function isTranscriptArtifactProvider(provider: unknown): boolean {
  return provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER;
}

/** Whether a model finished this reply, so it has seen everything before it. */
export function isCompletedModelReply(message: AgentMessage): boolean {
  return (
    message.role === "assistant" &&
    !isTranscriptArtifactProvider(message.provider) &&
    message.stopReason !== "error" &&
    message.stopReason !== "aborted"
  );
}

/** Whether earlier images may leave the model history: seen, or possibly rejected by the provider. */
export function releasesEarlierImages(message: AgentMessage): boolean {
  return (
    message.role === "assistant" &&
    (message.stopReason === "error" || isCompletedModelReply(message))
  );
}
