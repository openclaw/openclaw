import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import type { JsonSchemaObject } from "../shared/json-schema.types.js";
import { truncateUtf8Prefix } from "../utils/utf8-truncate.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { IsolatedCompletionError } from "./isolated-completion-error.js";
import type { RunIsolatedCompletionParams } from "./isolated-completion-types.js";
import { runIsolatedCompletion } from "./isolated-completion.js";
import { readToolExecutionRefusal } from "./tool-effect-receipt.js";
import { isToolResultError } from "./tool-result-error.js";

export type NoteExtraction = {
  systemPrompt: string;
  outputSchema: JsonSchemaObject;
  readResult: (
    value: unknown,
    source: string,
  ) => { noDurableFacts: string } | { excerpt: string; items: unknown[] }[];
  maxBytes: number;
  defaultPrompt: string;
};

export type MemoryImportRun = Omit<RunIsolatedCompletionParams, "systemPrompt" | "prompt"> & {
  tools: readonly AnyAgentTool[];
  instructions?: unknown;
};

export async function runMemoryImport(
  input: MemoryImportRun,
  work: {
    nextCursor: () => string | undefined;
    inventory: () => {
      files: { path: string; sha256: string; readPath: string }[];
      extraction?: NoteExtraction;
      savedMemories: boolean;
    };
    receipt: (path: string) => string | undefined;
    report: () => string;
  },
) {
  const { tools, instructions, ...model } = input;
  const { abortSignal: signal, assertCurrent } = model;
  const progress = tools.find((tool) => tool.name === "knowledge_memory_import_progress");
  const read = tools.find((tool) => tool.name === "read");
  if (!progress || !read) {
    throw new Error("This agent needs permission to read and import memory notes.");
  }
  const current = () => {
    signal?.throwIfAborted();
    assertCurrent?.();
  };
  const invoke = async (tool: AnyAgentTool, args: Record<string, unknown>) => {
    current();
    const reply = await tool.execute(randomUUID(), args, signal);
    current();
    if (readToolExecutionRefusal(reply) || isToolResultError(reply)) {
      throw new Error("The memory tool could not complete this operation.");
    }
    return reply.details;
  };
  let cursor: string | undefined;
  do {
    await invoke(progress, { operation: "check", ...(cursor ? { cursor } : {}) });
    const next = work.nextCursor();
    if (next && cursor && next <= cursor) {
      throw new Error("Couldn’t finish listing the selected notes.");
    }
    cursor = next;
  } while (cursor);
  const { files, extraction, savedMemories } = work.inventory();
  if (!extraction) {
    throw new Error("Couldn’t check the selected memory files.");
  }
  const prompt = extractTextFromChatContent(instructions, {
    joinWith: "\n",
    normalizeText: (text) => text.trim(),
  });
  const guidance = prompt === extraction.defaultPrompt ? undefined : prompt;
  for (const { readPath, ...file } of files) {
    try {
      let position: Record<string, unknown> = {};
      let pending: Record<string, unknown> | undefined;
      let review: Record<string, unknown> = { noDurableFacts: "Empty note." };
      for (;;) {
        const page = await invoke(read, { path: readPath, ...position });
        if (
          !isRecord(page) ||
          typeof page.content !== "string" ||
          (page.kind !== "text" && page.kind !== "truncated")
        ) {
          throw new Error("Couldn’t read the selected note.");
        }
        let remaining = page.content;
        while (remaining) {
          const prefix = truncateUtf8Prefix(remaining, extraction.maxBytes);
          const boundary = prefix.length < remaining.length ? prefix.lastIndexOf("\n") : -1;
          const excerpt = boundary < 0 ? prefix : prefix.slice(0, boundary + 1);
          remaining = remaining.slice(excerpt.length);
          if (!excerpt.trim()) {
            continue;
          }
          current();
          const reply = await runIsolatedCompletion({
            ...model,
            systemPrompt: extraction.systemPrompt,
            outputSchema: extraction.outputSchema,
            outputTextPolicy: "strict-visible",
            prompt: JSON.stringify({
              guidance,
              referenceDate: file.path.match(/(?:^|\/)(\d{4}-\d\d-\d\d)/u)?.[1],
              note: excerpt,
            }),
          });
          const result = extraction.readResult(JSON.parse(reply.text), excerpt);
          if (!Array.isArray(result)) {
            review = result;
            continue;
          }
          for (const batch of result) {
            if (pending) {
              await invoke(progress, { operation: "save", file, result: pending });
            }
            pending = batch;
          }
        }
        if (page.kind === "text") {
          break;
        }
        if (!isRecord(page.continuation)) {
          throw new Error("Couldn’t continue reading the selected note.");
        }
        const { offset, cursor: next } = page.continuation;
        position = { offset, ...(next !== undefined ? { cursor: next } : {}) };
      }
      const readReceipt = work.receipt(readPath);
      if (readReceipt) {
        await invoke(progress, {
          operation: "complete",
          file,
          readReceipt,
          result: pending ?? review,
        });
      }
    } catch (error) {
      current();
      if (error instanceof IsolatedCompletionError && error.code === "unsupported") {
        throw error;
      }
    }
  }
  if (savedMemories) {
    await invoke(progress, { operation: "import_lancedb" });
  }
  current();
  return work.report();
}
