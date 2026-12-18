import {
  DIAGNOSTIC_WORKER_RETAINED_STRUCTURES,
  type DiagnosticMemoryUsage,
  type DiagnosticWorkerRetainedData,
} from "../infra/diagnostic-process-types.js";
import { normalizeDiagnosticWorkerScript } from "../infra/worker-diagnostic-script.js";
import {
  assignOptionalFields,
  readObject,
  readObjectArray,
  readOptionalPositiveInteger,
  readRequiredFields,
  readRequiredNumber,
} from "./diagnostic-stability-readers.js";

const REQUIRED_MEMORY_FIELDS = [
  "rssBytes",
  "heapTotalBytes",
  "heapUsedBytes",
  "externalBytes",
  "arrayBuffersBytes",
] as const;
const OPTIONAL_MEMORY_FIELDS = [
  "anonymousRssBytes",
  "anonymousSwapBytes",
  "heapSizeLimitBytes",
  "oldGenerationAfterGcBytes",
  "workerCount",
  "postgresBridgeCount",
  "postgresPoolSelfRootCount",
  "workerHeapSampledCount",
  "workerHeapTotalBytes",
  "workerHeapUsedBytes",
  "workerExternalBytes",
  "workerArrayBuffersBytes",
  "workerArrayBuffersSampledCount",
] as const;
const OPTIONAL_WORKER_HEAP_FIELDS = [
  "threadId",
  "external",
  "arrayBuffers",
  "sampleAgeMs",
  "heapSizeLimitBytes",
  "oldGenerationAfterGcBytes",
] as const;
const OPTIONAL_RETAINED_FIELDS = [
  "stringBytes",
  "objects",
  "generations",
  "providers",
  "accounts",
] as const;

export function readMemoryUsage(input: unknown, label: string): DiagnosticMemoryUsage {
  const memory = readObject(input, label);
  const result: DiagnosticMemoryUsage = readRequiredFields(
    memory,
    label,
    REQUIRED_MEMORY_FIELDS,
    readRequiredNumber,
  );
  assignOptionalFields(result, memory, label, OPTIONAL_MEMORY_FIELDS, readOptionalPositiveInteger);
  if (memory.workerMemoryScope === "direct") {
    result.workerMemoryScope = memory.workerMemoryScope;
  }
  if (
    memory.workerMemoryCoverage === "complete" ||
    memory.workerMemoryCoverage === "partial" ||
    memory.workerMemoryCoverage === "unavailable"
  ) {
    result.workerMemoryCoverage = memory.workerMemoryCoverage;
  }
  // The bundle byte limit bounds imported arrays; copy only known numeric fields and script names.
  const workerHeaps = readObjectArray(
    memory.workerHeaps,
    `${label}.workerHeaps`,
    (worker, entryLabel) => {
      const sample: NonNullable<DiagnosticMemoryUsage["workerHeaps"]>[number] = {
        script: normalizeDiagnosticWorkerScript(worker.script),
        ...readRequiredFields(
          worker,
          entryLabel,
          ["heapUsed", "heapTotal"] as const,
          readRequiredNumber,
        ),
      };
      assignOptionalFields(
        sample,
        worker,
        entryLabel,
        OPTIONAL_WORKER_HEAP_FIELDS,
        readOptionalPositiveInteger,
      );
      const retainedData = readObjectArray(
        worker.retainedData,
        `${entryLabel}.retainedData`,
        (entry, retainedLabel): DiagnosticWorkerRetainedData | undefined => {
          const structure = DIAGNOSTIC_WORKER_RETAINED_STRUCTURES.find(
            (c) => c === entry.structure,
          );
          if (!structure) {
            return undefined;
          }
          const retained: DiagnosticWorkerRetainedData = {
            structure,
            ...readRequiredFields(
              entry,
              retainedLabel,
              ["entries", "approximateBytes"] as const,
              readRequiredNumber,
            ),
          };
          assignOptionalFields(
            retained,
            entry,
            retainedLabel,
            OPTIONAL_RETAINED_FIELDS,
            readOptionalPositiveInteger,
          );
          if (typeof entry.truncated === "boolean") {
            retained.truncated = entry.truncated;
          }
          return retained;
        },
      );
      if (retainedData) {
        sample.retainedData = retainedData;
      }
      return sample;
    },
  );
  if (workerHeaps) {
    result.workerHeaps = workerHeaps;
  }
  const workerMemoryMissing = readObjectArray(
    memory.workerMemoryMissing,
    `${label}.workerMemoryMissing`,
    (
      worker,
      entryLabel,
    ): NonNullable<DiagnosticMemoryUsage["workerMemoryMissing"]>[number] | undefined => {
      const reason = worker.reason;
      return reason === "pending" || reason === "stale" || reason === "unavailable"
        ? {
            script: normalizeDiagnosticWorkerScript(worker.script),
            threadId: readRequiredNumber(worker.threadId, `${entryLabel}.threadId`),
            reason,
          }
        : undefined;
    },
  );
  if (workerMemoryMissing) {
    result.workerMemoryMissing = workerMemoryMissing;
  }
  return result;
}
