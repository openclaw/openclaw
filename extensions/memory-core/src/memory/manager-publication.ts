import { resolveRuntimeWorkerUrl } from "openclaw/plugin-sdk/process-runtime";
import {
  openOpenClawAgentSqliteWorkerStoreV2,
  captureOpenClawAgentDatabaseExecution,
  supportsOpenClawAgentDatabaseExecution,
  type OpenClawAgentDatabaseExecution,
  type SqliteWorkerStore,
} from "openclaw/plugin-sdk/sqlite-runtime";
import { memoryCpuProcessEntrypoints } from "./manager-cpu-entrypoints.js";
import type { MemoryDatabaseAdmission } from "./manager-database-admission.js";
import { MemoryIndexRevisionConflictError } from "./manager-db-kernel.js";
import type {
  MemoryEmbeddingCacheMutation,
  MemoryPublicationOperations,
  MemoryPublicationResult,
  MemoryPublicationState,
} from "./manager-publication-task.js";
import {
  memoryEmbeddingCacheBatches,
  memoryEmbeddingCacheFitsInline,
  memoryPublicationBatches,
  memoryPublicationGroup,
  memoryPublicationHeader,
  memoryPublicationInline,
  releaseMemoryPublication,
} from "./manager-publication-transfer.js";
import type { MemorySourceIndexReplacement } from "./manager-source-index-kernel.js";

type PublicationScope = Pick<SqliteWorkerStore<MemoryPublicationOperations>, "execute">;
type PublicationRunner = <T>(
  run: () => Promise<MemoryPublicationResult<T>>,
  prepare: () => Promise<boolean>,
) => Promise<T | undefined>;

export async function initializePublishedMemory(
  options: Parameters<typeof openOpenClawAgentSqliteWorkerStoreV2>[0],
  schema: MemoryPublicationOperations["schema.admit"]["input"] | undefined,
  assertCurrent: () => void,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const worker = await openOpenClawAgentSqliteWorkerStoreV2<MemoryPublicationOperations>(
    options,
    { version: 2, assertCurrent },
    {
      moduleUrl: resolveRuntimeWorkerUrl(memoryCpuProcessEntrypoints.publication),
      input: { kind: "agent" },
    },
  );
  try {
    await worker.prepare({ signal });
    const admitted = schema
      ? await runMemoryPublication({
          run: () =>
            worker.execute({ type: "schema.admit", input: schema }, assertCurrent, { signal }),
          prepare: async () => true,
        })
      : undefined;
    return { worker, admitted };
  } catch (error) {
    await worker.close();
    throw error;
  }
}

export async function withPublishedMemoryExecution(
  options: Parameters<typeof openOpenClawAgentSqliteWorkerStoreV2>[0] | undefined,
  source: MemoryDatabaseAdmission["identity"],
  run: () => Promise<void>,
): Promise<void> {
  let execution: OpenClawAgentDatabaseExecution | undefined;
  if (options && supportsOpenClawAgentDatabaseExecution(options)) {
    if (!source) {
      throw new Error("Memory publication requires its live file owner");
    }
    execution = captureOpenClawAgentDatabaseExecution(options, {
      expectedIdentity: {
        kind: "file",
        physicalIdentity: source.identity,
        nativeLocation: source.filename,
        birthtime: source.birthtime,
      },
    });
  }
  const failures: unknown[] = [];
  for (const settle of [run, () => execution?.release()]) {
    try {
      await settle();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, `${String(failures[0])}; Memory sync cleanup failed`, {
      cause: failures[0],
    });
  }
}

export async function runMemoryPublication<T>(params: {
  run: () => Promise<MemoryPublicationResult<T>>;
  prepare: () => Promise<boolean>;
}): Promise<Extract<MemoryPublicationResult<T>, { ok: true }> | undefined> {
  if (!(await params.prepare())) {
    return undefined;
  }
  const result = await params.run();
  if (result.ok) {
    return result;
  }
  throw Object.assign(
    result.error.name === "MemoryIndexRevisionConflictError"
      ? new MemoryIndexRevisionConflictError(result.error.message)
      : new Error(result.error.message),
    result.error,
    { entered: result.entered, committed: result.committed },
  );
}

export async function publishMemorySource(params: Parameters<typeof publishMemorySourceOnce>[0]) {
  const printed = Array.isArray(params.replacement) ? [...params.replacement] : params.replacement;
  try {
    return await publishMemorySourceOnce(params);
  } finally {
    releaseMemoryPublication(printed);
  }
}

async function publishMemorySourceOnce(params: {
  replacement: MemorySourceIndexReplacement | MemorySourceIndexReplacement[];
  state: () => MemoryPublicationState;
  execute: PublicationScope["execute"];
  run: <T>(operation: (scope: PublicationScope) => Promise<T>) => Promise<T>;
  publish: PublicationRunner;
  prepare: () => Promise<boolean>;
  signal?: AbortSignal;
  assertPublished: (() => void) | undefined;
}) {
  const { replacement, state, execute, run, publish, prepare, signal, assertPublished } = params;
  if (Array.isArray(replacement)) {
    return publish(() => {
      const sources = memoryPublicationGroup(replacement);
      if (!sources) {
        throw new Error("Memory publication group exceeds its bounded transfer");
      }
      return execute(
        { type: "source.replace.group", input: { sources, state: state() } },
        { signal },
      );
    }, prepare);
  }
  const inline = memoryPublicationInline(replacement);
  if (inline) {
    return publish(
      () =>
        execute(
          {
            type: "source.replace.inline",
            input: {
              header: memoryPublicationHeader(replacement),
              fragments: inline.fragments,
              state: state(),
            },
          },
          { signal },
        ),
      prepare,
    );
  }
  return run(async (scope) => {
    const header = memoryPublicationHeader(replacement);
    await scope.execute({ type: "stage.start", input: { header } }, { signal });
    for (const fragments of memoryPublicationBatches(replacement)) {
      await scope.execute({ type: "stage.append", input: { fragments } }, { signal });
    }
    const result = await publish(
      () =>
        scope.execute(
          {
            type: "source.replace",
            input: { state: state(), verifiedFile: replacement.verifiedFile },
          },
          { signal },
        ),
      prepare,
    );
    assertPublished?.();
    if (result === undefined) {
      await scope.execute({ type: "stage.discard", input: undefined });
    }
    return result;
  });
}

export async function publishMemoryEmbeddingCache(params: {
  scope: PublicationScope;
  mutation: MemoryEmbeddingCacheMutation;
  prepare: () => boolean;
  signal?: AbortSignal;
  publish: PublicationRunner;
}): Promise<boolean | undefined> {
  const { scope, mutation, prepare, signal, publish } = params;
  const preparePublication = async () => prepare();
  if (mutation.kind === "clear") {
    return await publish(
      () =>
        scope.execute(
          { type: "cache.clear", input: { identities: mutation.identities } },
          { signal },
        ),
      preparePublication,
    );
  }
  if (memoryEmbeddingCacheFitsInline(mutation.header, mutation.entries)) {
    return await publish(
      () =>
        scope.execute(
          {
            type: "cache.write.inline",
            input: { header: mutation.header, entries: mutation.entries },
          },
          { signal },
        ),
      preparePublication,
    );
  }
  await scope.execute(
    { type: "cache.stage.start", input: { header: mutation.header } },
    { signal },
  );
  for (const fragments of memoryEmbeddingCacheBatches(mutation.entries)) {
    await scope.execute({ type: "stage.append", input: { fragments } }, { signal });
  }
  const current = await publish(
    () => scope.execute({ type: "cache.write", input: undefined }, { signal }),
    preparePublication,
  );
  if (current === undefined) {
    await scope.execute({ type: "stage.discard", input: undefined });
  }
  return current;
}
