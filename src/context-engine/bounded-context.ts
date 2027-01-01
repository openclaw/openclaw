import { createHash } from "node:crypto";
import { estimateTokens } from "../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import { selectBoundedContextStart } from "../config/sessions/session-bounded-context-selection.js";
import type { AssembleResult } from "./types.js";

export function boundContextEngineAssembly(
  assembled: AssembleResult,
  maxBytes: number | undefined,
  tokenBudget?: number,
  additionalBytes?: ReadonlyMap<AssembleResult["messages"][number], number>,
  options?: { enforceTokenBudget?: boolean },
): AssembleResult {
  if (maxBytes === undefined) {
    return assembled;
  }
  const { messages } = assembled;
  const measure = (index: number) => {
    const message = messages[index]!;
    const extraBytes = additionalBytes?.get(message) ?? 0;
    return {
      bytes: Buffer.byteLength(JSON.stringify(message), "utf8") + extraBytes,
      tokens: estimateTokens(message) + (extraBytes ? Math.ceil(extraBytes / 4) : 0),
    };
  };
  const cut = selectBoundedContextStart(messages, maxBytes, tokenBudget, measure, options);
  if (!cut) {
    return assembled;
  }
  const retained = messages.slice(cut);
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        assembled.contextProjection,
        maxBytes,
        messages[cut - 1],
        retained,
        assembled.systemPromptAddition,
      ]),
    )
    .digest("hex");
  return {
    ...assembled,
    messages: retained,
    estimatedTokens: retained.reduce((sum, message) => {
      const extraBytes = additionalBytes?.get(message) ?? 0;
      return sum + estimateTokens(message) + (extraBytes ? Math.ceil(extraBytes / 4) : 0);
    }, 0),
    promptAuthority: "assembled",
    contextProjection: { mode: "thread_bootstrap", epoch: `bounded:${fingerprint}`, fingerprint },
  };
}
