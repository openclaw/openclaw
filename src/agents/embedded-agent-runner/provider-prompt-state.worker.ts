import { estimateStringTokenPressure } from "@openclaw/normalization-core/cjk-chars";
import { serveWorkerTasks } from "../../infra/worker-task-server.js";
import { fingerprintMessage } from "./prompt-cache-history.js";
import { prepareProviderPrompt } from "./provider-prompt-serialization.js";
import type { PromptPreparationTask, PromptPreparationResult } from "./provider-prompt-state.js";

serveWorkerTasks<PromptPreparationResult, PromptPreparationTask>(
  (task) => {
    if (!("history" in task)) {
      return { kind: "provider", prompt: prepareProviderPrompt(task) };
    }
    const { history, textSources } = task;
    return {
      kind: "history",
      fingerprints: history.map((message) => {
        const { stringBlock: _stringBlock, ...fingerprint } = fingerprintMessage(message);
        return fingerprint;
      }),
      textTokens: textSources?.map((source) => {
        if (typeof source === "string") {
          return estimateStringTokenPressure(source);
        }
        const content = history[source.messageIndex]?.content;
        if (!("blockIndex" in source)) {
          return typeof content === "string" ? estimateStringTokenPressure(content) : undefined;
        }
        const block = Array.isArray(content) ? content[source.blockIndex] : undefined;
        const text: unknown = block && Reflect.get(block, source.field);
        return typeof text === "string" ? estimateStringTokenPressure(text) : undefined;
      }),
    };
  },
  {
    transferList: (result) =>
      result.kind === "provider" && result.prompt.encoded
        ? [result.prompt.encoded.body.buffer]
        : [],
  },
);
