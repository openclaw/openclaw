import { createSqliteWorkerWriteAdmission } from "../infra/sqlite-worker-store.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db.js";
import type { OpenClawStateAsyncLeaseContext } from "../state/openclaw-state-lease-context.js";
import { runWithOpenClawStateLeaseWorker } from "../state/openclaw-state-lease-worker-operation.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerOperations } from "../state/openclaw-state-worker-contract.js";
import { runOpenClawStateWorkerOperation } from "../state/openclaw-state-worker-store.js";
import type { TranscriptExportChunk, TranscriptExportCommand } from "./store-export-contract.js";
import { TranscriptLibraryError } from "./store-read.js";
import type { TranscriptReadRequests } from "./store-worker-contract.js";
import type { TranscriptExportWriteKey } from "./store-worker.types.js";
import type { TranscriptWriteOperations } from "./store-write.worker-contract.js";

function unwrapTranscriptRead<Value>(
  result:
    | { ok: true; value: Value }
    | {
        ok: false;
        error: { type: TranscriptLibraryError["type"]; message: string; maxBytes?: number };
      },
): Value {
  if (!result.ok) {
    throw new TranscriptLibraryError(
      result.error.type,
      result.error.message,
      result.error.maxBytes,
    );
  }
  return result.value;
}

export function createTranscriptStoreOperation(
  options: Pick<OpenClawStateDatabaseOptions, "env" | "path" | "readOnly">,
  assertOwner?: () => void,
) {
  const context = captureOpenClawStateWorkerContext(options);
  const readOnly = options.readOnly;
  const assertCurrent = () => {
    context.admission.assertCurrent();
    assertOwner?.();
  };
  const read = async <Key extends keyof TranscriptReadRequests>(
    type: Key,
    request: OpenClawStateWorkerOperations[Key]["input"],
  ): Promise<TranscriptReadRequests[Key]["output"]> => {
    const input = { ...request, readOnly };
    const result = await runOpenClawStateWorkerOperation(
      context,
      (scope) => scope.execute<Key>({ type, input }),
      { assertCurrent },
    );
    assertCurrent();
    if (!result.ok) {
      throw new TranscriptLibraryError(
        result.error.type,
        result.error.message,
        result.error.maxBytes,
      );
    }
    return result.value;
  };
  const source = { env: context.environment, path: context.admission.databasePath };
  return {
    context,
    assertCurrent,
    databaseOptions: { env: context.environment, path: context.admission.databasePath, readOnly },
    async streamExport(
      command: TranscriptExportCommand,
      consume: (chunk: TranscriptExportChunk, signal: AbortSignal) => Promise<void>,
      signal?: AbortSignal,
    ) {
      if (!context.admission.identity.key.startsWith("file:") && !readOnly) {
        await runOpenClawStateWorkerOperation(context, async () => undefined, { assertCurrent });
      }
      const reply = await executeExistingOpenClawStateRead(
        { path: context.admission.databasePath, env: context.environment },
        command,
        {
          context,
          signal,
          live: true,
          async onChunkAsync(value, chunkSignal) {
            assertCurrent();
            // SAFETY: The fixed worker command owns the wire shape; callbacks stay in this process.
            await consume(value as TranscriptExportChunk, chunkSignal);
            assertCurrent();
          },
        },
      );
      assertCurrent();
      if (!reply?.ok || reply.type !== "meetingTranscripts.export") {
        throw new Error("Transcript export ended before completion.");
      }
      if (!reply.result.ok) {
        const { type, message, maxBytes } = reply.result.error;
        throw new TranscriptLibraryError(type, message, maxBytes);
      }
      return reply.result.read;
    },
    async writeExport<Key extends TranscriptExportWriteKey>(
      type: Key,
      request: TranscriptWriteOperations[Key]["input"],
      lease: OpenClawStateAsyncLeaseContext,
    ): Promise<void> {
      const input = { ...request, readOnly };
      assertCurrent();
      await runWithOpenClawStateLeaseWorker(lease, context, (scope, identity) =>
        scope.execute<Key>({ type, input: { ...input, lease: identity } }),
      );
    },
    read,
    async readEntries(
      params: TranscriptReadRequests["transcripts.readEntries"]["input"],
    ): Promise<TranscriptReadRequests["transcripts.readEntries"]["output"]> {
      assertCurrent();
      const reply = await executeExistingOpenClawStateRead(
        source,
        { type: "meetingTranscripts.readEntries", input: params },
        { context, current: true },
      );
      assertCurrent();
      return reply?.result
        ? unwrapTranscriptRead(reply.result)
        : read("transcripts.readEntries", { params });
    },
    async libraryEntry(
      params: TranscriptReadRequests["transcripts.libraryEntry"]["input"],
    ): Promise<TranscriptReadRequests["transcripts.libraryEntry"]["output"]> {
      assertCurrent();
      const reply = await executeExistingOpenClawStateRead(
        source,
        { type: "meetingTranscripts.libraryEntry", input: params },
        { context, current: true },
      );
      assertCurrent();
      return reply?.result
        ? unwrapTranscriptRead(reply.result)
        : read("transcripts.libraryEntry", { params });
    },
    async write<Key extends keyof TranscriptWriteOperations>(
      type: Key,
      request: TranscriptWriteOperations[Key]["input"],
      assertWriteOwner?: () => void,
    ): Promise<TranscriptWriteOperations[Key]["output"]> {
      const input = { ...request, readOnly };
      const assertWriteCurrent = () => {
        assertCurrent();
        assertWriteOwner?.();
      };
      return runOpenClawStateWorkerOperation(
        context,
        (scope) => scope.execute<Key>({ type, input }),
        {
          assertCurrent: assertWriteCurrent,
          createAdmission: createSqliteWorkerWriteAdmission(assertWriteCurrent, [
            context.admission.databasePath,
          ]),
        },
      );
    },
  };
}

export type TranscriptStoreOperation = ReturnType<typeof createTranscriptStoreOperation>;
