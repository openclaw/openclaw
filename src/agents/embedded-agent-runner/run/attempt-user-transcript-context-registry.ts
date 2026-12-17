import type { AgentMessage } from "../../runtime/index.js";
import type { UserTranscriptContext } from "./attempt-llm-boundary.types.js";

export function createUserTranscriptContextRegistry() {
  const contexts: UserTranscriptContext[] = [];

  const upsert = (
    runtimeMessage: AgentMessage,
    transcriptMessage: AgentMessage,
    recorder?: UserTranscriptContext["recorder"],
  ) => {
    const context = { runtimeMessage, transcriptMessage, ...(recorder ? { recorder } : {}) };
    const existingIndex = contexts.findIndex(
      (candidate) => candidate.runtimeMessage === runtimeMessage,
    );
    if (existingIndex === -1) {
      contexts.push(context);
    } else if (
      contexts[existingIndex]!.transcriptMessage !== transcriptMessage ||
      contexts[existingIndex]!.recorder !== recorder
    ) {
      contexts[existingIndex] = context;
    }
  };

  return {
    clear: () => {
      contexts.length = 0;
    },
    list: (
      latestRuntimeMessage?: AgentMessage,
      latestTranscriptMessage?: AgentMessage,
      recorder?: UserTranscriptContext["recorder"],
    ) => {
      if (latestRuntimeMessage && latestTranscriptMessage) {
        upsert(latestRuntimeMessage, latestTranscriptMessage, recorder);
      }
      return contexts as readonly UserTranscriptContext[];
    },
    record: upsert,
  };
}
