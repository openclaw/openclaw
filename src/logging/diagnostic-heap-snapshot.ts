import fs from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { writeHeapSnapshot } from "node:v8";
import { Worker } from "node:worker_threads";
import { observeRuntimeProfileCapability } from "../infra/runtime-capabilities.js";
import { findTrackedWorker } from "../infra/worker-cpu.js";
import { reserveDiagnosticProfileFile } from "./diagnostic-profile-file.js";
import {
  captureDiagnosticProfile,
  createInspectorProfileCapture,
  type DiagnosticProfileOutcome,
  ProfileFailure,
} from "./diagnostic-profile.js";
import { createSubsystemLogger } from "./subsystem.js";

const MAX_HEAP_BYTES = 6 * 1024 ** 3;
const COOLDOWN_MS = 60_000;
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
    if (stopped.aborted) {
      stop();
      return;
    }
    stopped.addEventListener("abort", stop, { once: true });
    pending.then(resolve, reject).finally(() => stopped.removeEventListener("abort", stop));
  });
}

async function captureWorkerHeapSnapshot(options: CaptureOptions & { threadId: number }) {
  const { threadId } = options;
  let ownedPath: string | undefined;
  let script = "";
  let elapsedMs = 0;
  let heapUsedBefore = 0;
  let heapUsedAfter = 0;
  const assertActive = () => {
    if (options.signal.aborted || !options.hasAuthority()) {
      throw new ProfileFailure("cancelled");
    }
  };
  const outcome = await captureDiagnosticProfile({
    ...options,
    durationMs: 0,
    create: () => {
      const exited = new AbortController();
      const stopped = AbortSignal.any([options.signal, exited.signal]);
      const onExit = () => exited.abort(new Error(`worker ${threadId} exited during capture`));
      let worker: Worker | undefined;
      let file: Awaited<ReturnType<typeof reserveDiagnosticProfileFile>> | undefined;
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
          if (performance.now() < nextCaptureAt) {
            throw new ProfileFailure("cooldown");
          }
          worker = tracked.worker;
          script = tracked.script;
          worker.once("exit", onExit);
          heapUsedBefore = (await settleUnlessStopped(worker.getHeapStatistics(), stopped))
            .used_heap_size;
          if (heapUsedBefore > MAX_HEAP_BYTES) {
            throw new ProfileFailure("heap-too-large");
          }
          file = await reserveDiagnosticProfileFile("heap", assertActive);
          ownedPath = file.path;
        },
        start: async () => {
          log.warn(
            "Writing worker heap snapshot: the worker pauses until capture finishes; the main thread keeps running",
            { threadId, script, heapUsedBefore, reason: options.reason },
          );
          const startedAt = performance.now();
          try {
            const snapshot = await settleUnlessStopped(worker!.getHeapSnapshot(), stopped, (late) =>
              late.destroy(),
            );
            await pipeline(snapshot, file!.handle.createWriteStream(), { signal: stopped });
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
          worker?.off("exit", onExit);
          await file?.handle.close().catch(() => {});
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
  return removeFailedCapture(outcome, ownedPath);
}
