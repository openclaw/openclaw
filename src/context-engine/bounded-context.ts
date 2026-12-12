import { createHash } from "node:crypto";
import { estimateTokens } from "../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import { selectBoundedContextStart } from "../config/sessions/session-bounded-context-selection.js";
import type { AssembleResult } from "./types.js";

/** Bounds only the model view; required instructions and the pending input stay with their owners. */
export function boundContextEngineAssembly(
  assembled: AssembleResult,
  maxBytes: number | undefined,
  tokenBudget?: number,
): AssembleResult {
  if (maxBytes === undefined) {
    return assembled;
  }
  const { messages } = assembled;
  const cut = selectBoundedContextStart(messages, maxBytes, tokenBudget, (index) => {
    const message = messages[index]!;
    return {
      bytes: Buffer.byteLength(JSON.stringify(message), "utf8"),
      tokens: estimateTokens(message),
    };
  });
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
    estimatedTokens: retained.reduce((sum, message) => sum + estimateTokens(message), 0),
    promptAuthority: "assembled",
    // Persistent backends must replace the old native context, not append a
    // bounded view to a thread that still contains the omitted messages.
    contextProjection: { mode: "thread_bootstrap", epoch: `bounded:${fingerprint}`, fingerprint },
  };
}
