import { WorkerTaskError } from "@openclaw/worker-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ContextPreparationTimeoutError } from "../../agents/failover/local-preparation-error.js";
import { WorkerTaskPool } from "../../infra/worker-task-pool.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import {
  readSessionTranscriptModelContextInWorker,
  streamSessionEntriesInWorker,
} from "./session-transcript-read-worker-runtime.js";

const run = vi.fn();

const target = {
  agentId: "main",
  sessionId: "context-budget",
  sessionKey: "agent:main:context-budget",
  storePath: "/synthetic/agents/main/sessions/sessions.json",
};

beforeEach(() => {
  run.mockReset();
  vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementation((prepare, options) =>
    run(typeof prepare === "function" ? prepare() : prepare, options),
  );
});
afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  vi.restoreAllMocks();
});

it("gives cold context reads three minutes while preserving caller cancellation", async () => {
  const context = { events: [] };
  run.mockResolvedValue({ ok: true, value: context });
  const controller = new AbortController();
  await expect(
    readSessionTranscriptModelContextInWorker(target, undefined, controller.signal),
  ).resolves.toBe(context);
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ kind: "model-context", target }), {
    diagnosticOperation: "model-context",
    timeoutMs: 180_000,
    signal: controller.signal,
  });
  controller.abort();
  await expect(
    readSessionTranscriptModelContextInWorker(target, undefined, controller.signal),
  ).rejects.toBe(controller.signal.reason);
  expect(run).toHaveBeenCalledOnce();
});

it("preserves the worker timeout cause and identifies local context preparation", async () => {
  const cause = new WorkerTaskError("worker task timed out", "timeout");
  run.mockRejectedValue(cause);
  const failure = await readSessionTranscriptModelContextInWorker(target, undefined).catch(
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ContextPreparationTimeoutError);
  expect(failure).toMatchObject({ code: "timeout", cause });
});

it("preserves unrelated worker failures", async () => {
  const failure = new WorkerTaskError("worker task closed", "unavailable");
  run.mockRejectedValue(failure);
  await expect(readSessionTranscriptModelContextInWorker(target, undefined)).rejects.toBe(failure);
});

it("refuses a queued session export before admitting its worker input", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const admitted = vi.fn();
  const controller = new AbortController();
  const reason = new Error("queued export stopped");
  vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementationOnce(async (prepare, options) => {
    entered.resolve();
    await release.promise;
    const input = typeof prepare === "function" ? await prepare() : prepare;
    admitted(input);
    await options?.onRequest?.(
      { kind: "session-entries", index: 0, value: { summary: null } },
      { signal: controller.signal, yieldSignal: controller.signal },
    );
    return { ok: true, value: { entries: [] } };
  });
  const pending = streamSessionEntriesInWorker(
    [{ absPath: target.sessionKey, options: target, pages: true, messages: false }],
    async () => {},
    controller.signal,
  );
  const rejected = expect(pending).rejects.toBe(reason);
  try {
    await entered.promise;
    controller.abort(reason);
  } finally {
    release.resolve();
  }
  await rejected;
  expect(admitted).not.toHaveBeenCalled();
});
