import { extractErrorCode, formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  jsonResult,
  memoryRecallResult,
  readMemoryArtifactProvenance,
} from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import type { readAgentMemoryFileForRecall } from "openclaw/plugin-sdk/memory-core-host-runtime-files";
import {
  attemptMemoryCorpus,
  composeMemoryCorpusMetadata,
  readMemoryCorpusSupplements,
  runMemoryCorpusDeadline,
  type MemoryCorpusAttempt,
} from "./memory-corpus.js";

type MemoryReadRequest = {
  requestedCorpus?: "memory" | "wiki" | "all";
  relPath: string;
  from?: number;
  lines?: number;
  agentId?: string;
  agentSessionKey?: string;
  sandboxed?: boolean;
  signal?: AbortSignal;
};

function attemptValue<T>(attempt: MemoryCorpusAttempt<T> | null): T | null {
  return !attempt || attempt.outcome === "not-registered" ? null : attempt.value;
}

export async function executeMemoryReadResult(
  params: MemoryReadRequest & { read: () => ReturnType<typeof readAgentMemoryFileForRecall> },
) {
  const read = async () => {
    const { result, source: readSource } = await params.read();
    const record = readSource && (await readMemoryArtifactProvenance(readSource));
    return {
      result,
      untrusted: record?.originClass === "untrusted",
    };
  };
  if (params.requestedCorpus !== "all" && params.requestedCorpus !== "wiki") {
    try {
      const { result, untrusted } = await read();
      return memoryRecallResult(result, untrusted);
    } catch (error) {
      return jsonResult({
        path: params.relPath,
        text: "",
        status: "error",
        code: extractErrorCode(error) ?? "MEMORY_READ_FAILED",
        error: formatErrorMessage(error),
      });
    }
  }
  return await runMemoryCorpusDeadline({
    operation: "memory_get",
    parentSignal: params.signal,
    run: async (signal) => {
      const [memory, wiki] = await Promise.all([
        params.requestedCorpus === "all" ? attemptMemoryCorpus({ signal, run: read }) : null,
        readMemoryCorpusSupplements({
          lookup: params.relPath,
          fromLine: params.from,
          lineCount: params.lines,
          agentId: params.agentId,
          agentSessionKey: params.agentSessionKey,
          sandboxed: params.sandboxed,
          signal,
        }),
      ]);
      const memoryResult = attemptValue(memory);
      const wikiResult = attemptValue(wiki);
      const result =
        memoryResult?.result.status !== "not_found" && memoryResult !== null
          ? memoryResult.result
          : (wikiResult ??
            (memory?.outcome === "ok" || wiki.outcome === "ok"
              ? { status: "not_found" as const, path: params.relPath, text: "" as const }
              : { ...(memory ? { status: "error" } : {}), path: params.relPath, text: "" }));
      return memoryRecallResult(
        {
          ...result,
          ...composeMemoryCorpusMetadata(memory ? [memory, wiki] : [wiki]),
        },
        memoryResult?.untrusted === true,
      );
    },
  });
}
