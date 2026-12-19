import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { PersistedUserTurnMessage } from "../sessions/user-turn-input.types.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import { recordModelFallbackStop } from "./failover-error.js";
import { isAutomaticMemoryImport } from "./knowledge-scribe-scope.js";
import { readToolExecutionRefusal } from "./tool-effect-receipt.js";
import { resolveToolResultFailureKind } from "./tool-result-error.js";
import type { AnyAgentTool } from "./tools/common.js";

export const MEMORY_IMPORT_TOOL = "knowledge_memory_import_progress";

export async function runAutomaticMemoryImport(params: {
  selection: unknown;
  inputMessage?: PersistedUserTurnMessage;
  tools: readonly AnyAgentTool[];
  signal?: AbortSignal;
  assertCurrent?: () => void;
}): Promise<string | undefined> {
  if (!isAutomaticMemoryImport(params.selection)) {
    return undefined;
  }
  try {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
    const tool = params.tools.find((entry) => entry.name === MEMORY_IMPORT_TOOL);
    if (!tool) {
      throw new Error(
        "Memory import is unavailable in this chat. Review this agent’s tool permissions.",
      );
    }
    let instructions: string | undefined;
    if (params.selection.instructionsFromInput) {
      const text = extractTextFromChatContent(params.inputMessage?.content, {
        joinWith: "\n",
        normalizeText: (value) => value,
      });
      if (
        !text?.trim() ||
        (params.inputMessage?.provenance && params.inputMessage.provenance.kind !== "external_user")
      ) {
        throw new Error(
          "Your edited instructions are unavailable. Open Knowledge → Scribes and enter them again.",
        );
      }
      instructions = text;
    }
    const result = await tool.execute(
      randomUUID(),
      { operation: "import", ...(instructions !== undefined && { instructions }) },
      params.signal,
    );
    params.signal?.throwIfAborted();
    const failure = resolveToolResultFailureKind(result);
    if (readToolExecutionRefusal(result) || failure === "blocked") {
      throw new Error("Memory import was refused. Review this chat’s tool permissions.");
    }
    if (failure || (isRecord(result) && result.isError === true)) {
      throw new Error(
        "Memory import couldn’t finish. Open Knowledge → Scribes to review Learn from Memory.",
      );
    }
    const value: unknown = result.details;
    const summary = isRecord(value) ? value.importSummary : undefined;
    if (
      !isRecord(summary) ||
      typeof summary.complete !== "boolean" ||
      !["read", "saved", "alreadyKnown", "skipped", "unfinished"].every(
        (key) => Number.isSafeInteger(summary[key]) && Number(summary[key]) >= 0,
      ) ||
      (summary.complete && summary.unfinished !== 0)
    ) {
      throw new Error(
        "Couldn’t confirm the import’s progress. Open Knowledge → Scribes to review Learn from Memory.",
      );
    }
    return `Scribe status: ${summary.complete ? "done" : "needs attention"} — Read ${Number(summary.read)} sources. Saved ${Number(summary.saved)} facts. Already known: ${Number(summary.alreadyKnown)}. Skipped: ${Number(summary.skipped)}. Unfinished: ${Number(summary.unfinished)}.`;
  } catch (error) {
    if (error instanceof Error) {
      recordModelFallbackStop(error);
    }
    throw error;
  }
}
