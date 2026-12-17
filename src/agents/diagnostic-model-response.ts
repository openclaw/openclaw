import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";

export function resolveDiagnosticModelResponse(result: EmbeddedAgentRunResult): string | undefined {
  if (result.meta.livenessState === "blocked" || result.meta.providerStarted === false) {
    return undefined;
  }
  const rawText = result.meta.finalAssistantMessageRawText ?? result.meta.finalAssistantRawText;
  return rawText?.trim() ? rawText : undefined;
}
