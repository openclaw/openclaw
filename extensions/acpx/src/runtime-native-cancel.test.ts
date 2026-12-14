import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { expect, it, vi } from "vitest";
import {
  observeWorkerTermination,
  type AcpxProcessSystemFixture,
} from "./process-reaper.test-support.js";
import { withProcessRuntime } from "./runtime-process.test-support.js";
import {
  makeEmptySessionStore,
  makeRuntime,
  makeTurn,
  runtimeProcessLifecycle,
} from "./runtime.test-support.js";

const sessionKey = "agent:main:harness:cold";
const worker = {
  pid: 101,
  startedAt: "2026-01-01T00:00:00.000Z",
  launchId: "launch",
  command: "fixture",
  args: [],
  cwd: "/tmp",
  scope: { kind: "runtime-session" as const, sessionKey },
};

function pendingSpawn(system?: AcpxProcessSystemFixture) {
  const hook = createDeferred<void>();
  const fixture = makeRuntime(
    makeEmptySessionStore(),
    {
      processLifecycle: { onSpawned: () => hook.promise },
    },
    { openclawProcessCleanup: system },
  );
  const lifecycle = runtimeProcessLifecycle(fixture.runtime);
  return { ...fixture, hook, lifecycle, spawning: lifecycle.onSpawned(worker) };
}

it.each(["exit", "rejection"] as const)(
  "forgets the worker on %s during spawn",
  async (disposition) => {
    const { runtime, lifecycle, spawning, hook } = pendingSpawn();
    if (disposition === "exit") {
      await lifecycle.onExit({ ...worker, exitCode: 0, signal: null, exitedAt: worker.startedAt });
      hook.resolve();
      await spawning;
    } else {
      hook.reject(new Error("admission rejected"));
      await expect(spawning).rejects.toThrow("admission rejected");
    }
    expect(runtime["liveWorkers"].has(worker.pid)).toBe(false);
  },
);

it.each([
  "pre-aborted",
  "cold start",
  "wrapped on Darwin",
  "unavailable inspection",
  "settled during inspection",
  "teardown error",
] as const)("targets only the aborted native worker: %s", async (phase) => {
  const darwin = phase !== "pre-aborted" && phase !== "cold start";
  const census = createDeferred<void>();
  const { runtime, delegate, wrappedStore, spawning, hook } = pendingSpawn(
    darwin
      ? {
          platform: "darwin",
          listProcesses: async () => {
            await census.promise;
            if (phase === "unavailable inspection") {
              throw new Error("ps unavailable");
            }
            return [
              { pid: worker.pid, ppid: process.pid, command: "node codex-acp-wrapper.mjs" },
              { pid: 102, ppid: worker.pid, command: "adapter" },
              { pid: 103, ppid: 102, command: "tool" },
              { pid: 104, ppid: process.pid, command: "another session" },
            ];
          },
        }
      : undefined,
  );
  const timers = vi.spyOn(globalThis, "setTimeout");
  const kill = observeWorkerTermination();
  const stop = vi.spyOn(await import("./process-reaper.js"), "forceStopAcpxWorker");
  const started = createDeferred<void>();
  const publishRecord = createDeferred<void>();
  const finished = createDeferred<{ status: "cancelled" }>();
  vi.spyOn(delegate, "startTurn").mockImplementation((input) => {
    started.resolve();
    return makeTurn(input, {
      promptStarted: publishRecord.promise.then(() =>
        wrappedStore.save({
          acpxRecordId: sessionKey,
          lastRequestId: input.requestId,
          pid: worker.pid,
          agentStartedAt: worker.startedAt,
        }),
      ),
      result: finished.promise,
    });
  });
  const controller = new AbortController();
  if (phase === "pre-aborted") {
    controller.abort();
  }
  const handle = {
    sessionKey,
    backend: "acpx",
    runtimeSessionName: sessionKey,
    bridgeSession: { native: true, sessionKey },
  };
  const turn = runtime.startTurn({
    handle,
    requestId: "cold",
    mode: "prompt",
    text: "hi",
    signal: controller.signal,
  });
  try {
    await started.promise;
    controller.abort();
    publishRecord.resolve();
    await turn.promptStarted;
    const deadline = timers.mock.calls.find(([, ms]) => ms === 10_000)?.[0];
    assert(typeof deadline === "function", "Missing teardown deadline");
    if (phase === "teardown error") {
      const reported = createDeferred<string>();
      vi.spyOn(await import("openclaw/plugin-sdk/logging-core"), "logError").mockImplementationOnce(
        reported.resolve,
      );
      kill.mockImplementationOnce(() => {
        throw new Error("signal failed");
      });
      deadline();
      census.resolve();
      expect(await reported.promise).toContain("signal failed");
      return;
    }
    deadline();
    const stopping = stop.mock.results[0];
    assert(stopping?.type === "return", "Missing worker teardown");
    if (phase === "settled during inspection") {
      finished.resolve({ status: "cancelled" });
      await turn.result;
    }
    census.resolve();
    await stopping.value;
    const expected =
      phase === "settled during inspection"
        ? []
        : phase === "wrapped on Darwin"
          ? [103, 102, worker.pid]
          : [worker.pid];
    const signal = phase === "unavailable inspection" ? "SIGTERM" : "SIGKILL";
    expect(kill.mock.calls).toEqual(expected.map((pid) => [pid, signal, { detached: false }]));
  } finally {
    census.resolve();
    hook.resolve();
    finished.resolve({ status: "cancelled" });
    await Promise.all([spawning, turn.result]);
  }
});

it(
  "drops peer output after a native abort even if the peer reports end_turn",
  () =>
    withProcessRuntime(
      "acpx-aborted-end-turn",
      async ({ runtime, directory }) => {
        const controller = new AbortController();
        const handle = await runtime.ensureSession({
          sessionKey,
          agent: "fixture",
          mode: "persistent",
          bridgeSession: { agentId: "main", sessionKey, native: true },
        });
        const turn = runtime.startTurn({
          handle,
          requestId: "late-output",
          mode: "prompt",
          text: "hello",
          signal: controller.signal,
        });
        const chunks: string[] = [];
        for await (const event of turn.events) {
          if (event.type === "text_delta") {
            chunks.push(event.text);
            controller.abort();
          }
        }
        const result = await turn.result;
        expect(await fs.readFile(path.join(directory, "late-chunk"), "utf8")).toBe("sent");
        expect({ chunks, status: result.status }).toEqual({
          chunks: ["First chunk"],
          status: "cancelled",
        });
      },
      { args: ["--reply-on-cancel"] },
    ),
  25_000,
);
