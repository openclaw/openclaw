import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  openEngineWorkerStore,
  getDatabaseEngineInput,
  runEngineStoreOperation,
  type DatabaseEngineInput,
} from "openclaw/plugin-sdk/database-engine-runtime";
import { canonicalPathFromExistingAncestor } from "openclaw/plugin-sdk/file-access-runtime";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { SqliteWorkerError, type SqliteWorkerStore } from "openclaw/plugin-sdk/sqlite-runtime";
import { isLogbookWriteOperation } from "./store-contract.js";
import type {
  LogbookBatchInput,
  LogbookFrameInput,
  LogbookObservationInput,
  LogbookOperations,
} from "./store-contract.js";
import type { LogbookBatchStatus, LogbookCardDraft } from "./types.js";

const MAX_FRAME_OPERATIONS = 128;

function acquireLogbookFrameIo(root: string) {
  const state = resolveGlobalSingleton(Symbol.for("openclaw.logbookFrameIo"), () => ({
    queue: new KeyedAsyncQueue(),
    pending: 0,
  }));
  const accepted = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  return {
    run<T>(operation: () => Promise<T>): Promise<T> {
      if (closing) {
        return Promise.reject(new Error("Logbook frame I/O is closed"));
      }
      if (state.pending >= MAX_FRAME_OPERATIONS) {
        return Promise.reject(
          Object.assign(new Error("Logbook frame I/O queue capacity reached"), {
            code: "overloaded",
          }),
        );
      }
      state.pending += 1;
      const result = state.queue.enqueue(root, operation);
      accepted.add(result);
      const settle = () => {
        state.pending -= 1;
        accepted.delete(result);
      };
      void result.then(settle, settle);
      return result;
    },
    close(): Promise<void> {
      closing ??= Promise.allSettled(accepted).then(() => undefined);
      return closing;
    },
  };
}

type CapturedFrame = Omit<LogbookFrameInput, "path" | "byteSize" | "contentHash" | "idle"> & {
  buffer: Buffer;
};

export class LogbookStore {
  readonly framesDir: string;
  private closing: Promise<void> | undefined;

  static async open(dataDir: string, workerModuleUrl: URL): Promise<LogbookStore> {
    if (!dataDir) {
      throw new Error("Logbook data directory is required");
    }
    const root = await canonicalPathFromExistingAncestor(path.resolve(dataDir));
    const postgresInput = getDatabaseEngineInput("logbook");
    const worker = await openEngineWorkerStore<LogbookOperations>(
      {
        moduleUrl: workerModuleUrl,
        databasePath: path.join(dataDir, "logbook.sqlite"),
        input: {
          dataDir: root,
          postgresInput,
          busyTimeoutMs: resolveTimeoutMs("plugin.logbook.sqlite-lock", 5_000),
        },
      },
      postgresInput,
    );
    return new LogbookStore(dataDir, worker, acquireLogbookFrameIo(root), postgresInput);
  }

  private constructor(
    readonly dataDir: string,
    private readonly worker: SqliteWorkerStore<LogbookOperations>,
    private readonly frameIo: ReturnType<typeof acquireLogbookFrameIo>,
    private readonly postgresInput: DatabaseEngineInput,
  ) {
    this.framesDir = path.join(dataDir, "frames");
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      await this.frameIo.close();
      await this.worker.close();
    })();
    return this.closing;
  }

  private execute<Key extends keyof LogbookOperations>(
    type: Key,
    input: LogbookOperations[Key]["input"],
  ): Promise<LogbookOperations[Key]["output"]> {
    if (this.closing) {
      return Promise.reject(new SqliteWorkerError("Logbook store is closed", "closed"));
    }
    return this.executeWorker(type, input);
  }

  private executeWorker<Key extends keyof LogbookOperations>(
    type: Key,
    input: LogbookOperations[Key]["input"],
  ): Promise<LogbookOperations[Key]["output"]> {
    return runEngineStoreOperation(
      this.worker,
      this.postgresInput,
      isLogbookWriteOperation(type),
      (scope) => scope.execute({ type, input }),
      undefined,
      path.join(this.dataDir, "logbook.sqlite"),
    );
  }

  frameFilePath(day: string, capturedAtMs: number): string {
    return path.join(this.framesDir, day, `${capturedAtMs}.jpg`);
  }

  unbatchedActiveFrames(limit: number) {
    return this.execute("unbatchedActiveFrames", { limit });
  }

  countUnbatchedActiveFrames() {
    return this.execute("countUnbatchedActiveFrames", undefined);
  }

  framesInRange(startMs: number, endMs: number) {
    return this.execute("framesInRange", { startMs, endMs });
  }

  createBatch(params: LogbookBatchInput) {
    return this.execute("createBatch", params);
  }

  setBatchStatus(batchId: number, status: LogbookBatchStatus, error?: string, model?: string) {
    return this.execute("setBatchStatus", { batchId, status, error, model });
  }

  latestBatch() {
    return this.execute("latestBatch", undefined);
  }

  resetRunningBatches() {
    return this.execute("resetRunningBatches", undefined);
  }

  resetErrorBatches() {
    return this.execute("resetErrorBatches", undefined);
  }

  nextPendingBatch() {
    return this.execute("nextPendingBatch", undefined);
  }

  replaceObservations(batchId: number, day: string, segments: LogbookObservationInput[]) {
    return this.execute("replaceObservations", { batchId, day, segments });
  }

  observationsInRange(day: string, startMs: number, endMs: number, tailLimit?: number) {
    return this.execute("observationsInRange", { day, startMs, endMs, tailLimit });
  }

  cardsForDay(day: string, window?: { startMs: number; endMs: number }) {
    return this.execute("cardsForDay", { day, window });
  }

  countCardsForDay(day: string) {
    return this.execute("countCardsForDay", { day });
  }

  replaceCardsInWindow(day: string, startMs: number, endMs: number, drafts: LogbookCardDraft[]) {
    return this.execute("replaceCardsInWindow", {
      day,
      startMs,
      endMs,
      drafts,
    });
  }

  listDays() {
    return this.execute("listDays", undefined);
  }

  timelineForDay(day: string) {
    return this.execute("timelineForDay", { day });
  }

  getStandup(day: string) {
    return this.execute("getStandup", { day });
  }

  saveStandup(day: string, text: string) {
    return this.execute("saveStandup", { day, text });
  }

  captureFrame(input: CapturedFrame): Promise<number> {
    const { buffer } = input;
    return this.frameIo.run(async () => {
      const contentHash = createHash("sha256").update(buffer).digest("hex");
      const previous = await this.executeWorker("lastFrame", undefined);
      const filePath = this.frameFilePath(input.day, input.capturedAtMs);
      await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      await writeFile(filePath, buffer, { mode: 0o600 });
      return await this.executeWorker("insertFrame", {
        capturedAtMs: input.capturedAtMs,
        day: input.day,
        path: filePath,
        screenIndex: input.screenIndex,
        width: input.width,
        height: input.height,
        byteSize: buffer.byteLength,
        contentHash,
        idle: previous?.contentHash === contentHash,
      });
    });
  }

  framePayload(id: number) {
    return this.frameIo.run(async () => {
      const frame = await this.executeWorker("frameById", { id });
      if (!frame) {
        return null;
      }
      return {
        frameId: frame.id,
        capturedAtMs: frame.capturedAtMs,
        width: frame.width,
        height: frame.height,
        format: "jpeg" as const,
        base64: (await readFile(frame.path)).toString("base64"),
      };
    });
  }

  batchImages(batchId: number) {
    return this.frameIo.run(async () => {
      const frames = await this.executeWorker("sampledBatchFrames", { batchId });
      const images = [];
      for (const frame of frames) {
        images.push({ frame, buffer: await readFile(frame.path) });
      }
      return images;
    });
  }

  pruneFrames(olderThanMs: number) {
    return this.frameIo.run(() => this.executeWorker("pruneFrames", { olderThanMs }));
  }
}
