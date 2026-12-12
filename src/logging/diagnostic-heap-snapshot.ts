import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { writeHeapSnapshot } from "node:v8";
import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { hasNodeInspectorLoggingConflict } from "../../node-runtime-env.mjs";
import { observeRuntimeProfileCapability } from "../infra/runtime-capabilities.js";
import { findTrackedWorker } from "../infra/worker-cpu.js";
import {
  reserveDiagnosticProfileFile,
  settleDiagnosticProfileFile,
} from "./diagnostic-profile-file.js";
import {
  captureDiagnosticProfile,
  createInspectorProfileCapture,
  type DiagnosticProfileOutcome,
  ProfileFailure,
} from "./diagnostic-profile.js";
import { createSubsystemLogger } from "./subsystem.js";

const MAX_HEAP_BYTES = 6 * 1024 ** 3;
const COOLDOWN_MS = 60_000;
const WORKER_COMMAND_TIMEOUT_MS = 60_000;
const log = createSubsystemLogger("gateway").child("diagnostics/heap-snapshot");
let nextCaptureAt = 0;

type CaptureOptions = {
  reason?: string;
  threadId?: number;
  signal: AbortSignal;
  hasAuthority: () => boolean;
};

async function removeFailedCapture<Result>(
  outcome: DiagnosticProfileOutcome<Result>,
  ownedPath: string | undefined,
) {
  if (outcome.status === "unavailable" && ownedPath) {
    const removalFailed = await fs.unlink(ownedPath).then(
      () => false,
      () => true,
    );
    outcome.cleanupFailed ||= removalFailed;
  }
  return outcome;
}

/** Owns opt-in main-isolate snapshots; native capture cannot be interrupted. */
export async function captureDiagnosticHeapSnapshot(options: CaptureOptions) {
  if (options.threadId !== undefined) {
    return captureWorkerHeapSnapshot({ ...options, threadId: options.threadId });
  }
  let ownedPath: string | undefined;
  let elapsedMs = 0;
  let heapUsedAfter = 0;
  const outcome = await observeRuntimeProfileCapability(
    "heapSnapshot",
    captureDiagnosticProfile({
      ...options,
      durationMs: 0,
      create: (inspector) => {
        const capture = {
          setup: async () => {
            if (performance.now() < nextCaptureAt) {
              throw new ProfileFailure("cooldown");
            }
            if (process.memoryUsage().heapUsed > MAX_HEAP_BYTES) {
              throw new ProfileFailure("heap-too-large");
            }
            const file = await reserveDiagnosticProfileFile("heap", () => {
              if (options.signal.aborted || !options.hasAuthority()) {
                throw new ProfileFailure("cancelled");
              }
            });
            ownedPath = file.path;
            await file.handle.close();
          },
          start: async () => {
            const heapUsedBefore = process.memoryUsage().heapUsed;
            if (heapUsedBefore > MAX_HEAP_BYTES) {
              throw new ProfileFailure("heap-too-large");
            }
            log.warn("Writing heap snapshot: the main thread will block until capture finishes", {
              heapUsedBefore,
              reason: options.reason,
            });
            const startedAt = performance.now();
            try {
              writeHeapSnapshot(ownedPath!);
            } finally {
              // Starts after native work, so requests queued during a long stall cannot recapture.
              nextCaptureAt = performance.now() + COOLDOWN_MS;
            }
            elapsedMs = performance.now() - startedAt;
            // Metadata I/O can yield to fresh allocations; preserve the post-GC reading now.
            heapUsedAfter = process.memoryUsage().heapUsed;
          },
          stop: async () => ({
            profile: { path: ownedPath!, sizeBytes: (await fs.stat(ownedPath!)).size },
          }),
        };
        // V8 retains object IDs after native snapshots until its heap domain is disabled.
        return process.versions.bun
          ? { ...capture, close: () => {} }
          : createInspectorProfileCapture(inspector, {
              ...capture,
              disable: (session) => session.post("HeapProfiler.disable"),
            });
      },
      sanitize: (profile, _packageRoot, measurement) => ({
        ...profile,
        heapUsedBefore: measurement.before.heapUsed,
        heapUsedAfter,
        elapsedMs,
      }),
    }),
  );
  return removeFailedCapture(outcome, ownedPath);
}

function settleUnlessStopped<T>(
  pending: Promise<T>,
  stopped: AbortSignal,
  discard?: (late: T) => void,
): Promise<T> {
  if (discard) {
    void pending.then(
      (late) => stopped.aborted && discard(late),
      () => {},
    );
  }
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Error("worker heap snapshot stopped", { cause: stopped.reason }));
    pending.then(resolve, reject).finally(() => stopped.removeEventListener("abort", stop));
    if (stopped.aborted) {
      stop();
      return;
    }
    stopped.addEventListener("abort", stop, { once: true });
  });
}

function createWorkerInspectorSnapshot(
  inspector: typeof import("node:inspector/promises"),
  threadId: number,
  descriptor: number,
  stopped: AbortSignal,
) {
  const session = new inspector.Session();
  const attached = new Set<string>();
  const captured = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let target: string | undefined;
  let writeFailed = false;
  session.connect();
  session.on("NodeWorker.attachedToWorker", ({ params }) => {
    attached.add(params.sessionId);
    if (params.workerInfo.title.match(/^\[worker (\d+)\]/)?.[1] !== String(threadId)) {
      return;
    }
    target = params.sessionId;
    session
      .post("NodeWorker.sendMessageToWorker", {
        sessionId: target,
        message: JSON.stringify({ id: 1, method: "HeapProfiler.takeHeapSnapshot" }),
      })
      .catch(captured.reject);
  });
  session.on("NodeWorker.receivedMessageFromWorker", ({ params }) => {
    if (params.sessionId !== target) {
      return;
    }
    const reply: unknown = JSON.parse(params.message);
    if (!isRecord(reply)) {
      return;
    }
    if (
      reply.method === "HeapProfiler.addHeapSnapshotChunk" &&
      isRecord(reply.params) &&
      typeof reply.params.chunk === "string" &&
      !stopped.aborted &&
      !writeFailed
    ) {
      try {
        writeFileSync(descriptor, reply.params.chunk);
      } catch (error) {
        writeFailed = true;
        captured.reject(error);
      }
    }
    if (reply.id === 1) {
      if (reply.error === undefined) {
        captured.resolve();
      } else {
        captured.reject(new ProfileFailure("capture-failed"));
      }
    } else if (reply.id === 2) {
      if (reply.error === undefined) {
        released.resolve();
      } else {
        released.reject(new ProfileFailure("cleanup-failed"));
      }
    }
  });
  session.on("NodeWorker.detachedFromWorker", ({ params }) => {
    attached.delete(params.sessionId);
    if (params.sessionId === target) {
      target = undefined;
      captured.reject(new ProfileFailure("capture-failed"));
      released.resolve();
    }
  });
  return {
    start: async () => {
      await session.post("NodeWorker.enable", { waitForDebuggerOnStart: false });
      await settleUnlessStopped(captured.promise, stopped);
    },
    close: async () => {
      const timeout = new AbortController();
      const expired = delay(WORKER_COMMAND_TIMEOUT_MS, undefined, { signal: timeout.signal }).then(
        () => {
          throw new ProfileFailure("cleanup-failed");
        },
      );
      let cleanupFailed = false;
      try {
        await session.post("NodeWorker.disable");
        if (target) {
          await session.post("NodeWorker.sendMessageToWorker", {
            sessionId: target,
            message: JSON.stringify({ id: 2, method: "HeapProfiler.disable" }),
          });
          await Promise.race([released.promise, expired]);
        }
      } catch {
        cleanupFailed = true;
      } finally {
        timeout.abort();
        void expired.catch(() => {});
        const detached = await Promise.allSettled(
          [...attached].map((sessionId) => session.post("NodeWorker.detach", { sessionId })),
        );
        session.disconnect();
        cleanupFailed ||= detached.some((result) => result.status === "rejected");
      }
      if (cleanupFailed) {
        throw new ProfileFailure("cleanup-failed");
      }
    },
  };
}

async function captureWorkerHeapSnapshot(options: CaptureOptions & { threadId: number }) {
  const { threadId } = options;
  let ownedPath: string | undefined;
  let script = "";
  let elapsedMs = 0;
  let heapUsedBefore = 0;
  let heapUsedAfter = 0;
  let file: Awaited<ReturnType<typeof reserveDiagnosticProfileFile>> | undefined;
  const assertActive = () => {
    if (options.signal.aborted || !options.hasAuthority()) {
      throw new ProfileFailure("cancelled");
    }
  };
  const outcome = await captureDiagnosticProfile({
    ...options,
    durationMs: 0,
    create: (inspector) => {
      const exited = new AbortController();
      const stopped = AbortSignal.any([
        options.signal,
        exited.signal,
        AbortSignal.timeout(WORKER_COMMAND_TIMEOUT_MS),
      ]);
      const onExit = () => exited.abort(new Error(`worker ${threadId} exited during capture`));
      let worker: Worker | undefined;
      let inspectorCapture: ReturnType<typeof createWorkerInspectorSnapshot> | undefined;
      return {
        setup: async () => {
          const tracked = findTrackedWorker(threadId);
          if (!tracked) {
            throw new ProfileFailure("worker-not-found");
          }
          if (tracked.retiring) {
            throw new ProfileFailure("worker-retiring");
          }
          if (!(tracked.worker instanceof Worker)) {
            throw new ProfileFailure("unsupported");
          }
          if (!process.versions.bun && hasNodeInspectorLoggingConflict()) {
            throw new ProfileFailure("conflict");
          }
          if (performance.now() < nextCaptureAt) {
            throw new ProfileFailure("cooldown");
          }
          worker = tracked.worker;
          script = tracked.script;
          worker.once("exit", onExit);
          stopped.throwIfAborted();
          heapUsedBefore = (await settleUnlessStopped(worker.getHeapStatistics(), stopped))
            .used_heap_size;
          if (heapUsedBefore > MAX_HEAP_BYTES) {
            throw new ProfileFailure("heap-too-large");
          }
          file = await reserveDiagnosticProfileFile("heap", assertActive);
          ownedPath = file.path;
        },
        start: async () => {
          stopped.throwIfAborted();
          log.warn(
            "Writing worker heap snapshot: the worker pauses until capture finishes, and the Gateway main thread can stall while the snapshot streams",
            { threadId, script, heapUsedBefore, reason: options.reason },
          );
          const startedAt = performance.now();
          try {
            if (process.versions.bun) {
              const snapshot = await settleUnlessStopped(
                worker!.getHeapSnapshot(),
                stopped,
                (late) => late.destroy(),
              );
              await file!.handle.writeFile(snapshot, { signal: stopped });
            } else {
              inspectorCapture = createWorkerInspectorSnapshot(
                inspector,
                threadId,
                file!.handle.fd,
                stopped,
              );
              await inspectorCapture.start();
            }
          } finally {
            nextCaptureAt = performance.now() + COOLDOWN_MS;
          }
          elapsedMs = performance.now() - startedAt;
          heapUsedAfter = (await settleUnlessStopped(worker!.getHeapStatistics(), stopped))
            .used_heap_size;
        },
        stop: async () => ({
          profile: { path: ownedPath!, sizeBytes: (await fs.stat(ownedPath!)).size },
        }),
        close: async () => {
          try {
            await inspectorCapture?.close();
          } finally {
            worker?.off("exit", onExit);
          }
        },
      };
    },
    sanitize: (profile) => ({
      ...profile,
      threadId,
      script,
      heapUsedBefore,
      heapUsedAfter,
      elapsedMs,
    }),
  });
  return settleDiagnosticProfileFile(file, outcome);
}
