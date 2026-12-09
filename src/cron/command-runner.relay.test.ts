import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import * as spawn from "../process/spawn-utils.js";
import type { ServiceChildControlMessage } from "../process/supervisor/service-child-protocol.js";
import {
  closeStub,
  relayPeer,
} from "../process/supervisor/service-child-relay-host.fixture.test-support.js";
import { createWritableRelayChild } from "../process/supervisor/service-child-relay-host.test-support.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { runCronCommandJob } from "./command-runner.js";
import { cronTestJob } from "./service.fixture-builders.test-support.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function openCommandPeer(
  options: { input?: string; abortSignal?: AbortSignal; timeoutSeconds?: number } = {},
) {
  mockProcessPlatform("linux");
  const prepared = createDeferred();
  const launched = createDeferred();
  const stub = createWritableRelayChild((chunk: Buffer, _encoding, done) => {
    const message: ServiceChildControlMessage = JSON.parse(chunk.toString());
    if (message.type === "launch") {
      launched.resolve();
    }
    done();
  });
  const send = stub.sendMock.getMockImplementation()!;
  stub.sendMock.mockImplementationOnce((...args) => {
    const accepted = send(...args);
    prepared.resolve();
    return accepted;
  });
  vi.spyOn(spawn, "spawnProcess").mockReturnValueOnce(stub.child);
  const run = runCronCommandJob({
    job: cronTestJob({
      id: "relay-fixture",
      payload: {
        kind: "command",
        argv: ["fixture-command"],
        input: options.input,
        timeoutSeconds: options.timeoutSeconds,
      },
    }),
    abortSignal: options.abortSignal,
  });
  await awaitGateBeforeSettlement(
    prepared.promise,
    run,
    "Command settled before preparing its relay",
  );
  const { start, emit } = relayPeer(stub);
  emit({ type: "prepared" });
  await awaitGateBeforeSettlement(launched.promise, run, "Command settled before launch");
  const ready = () => emit({ type: "ready", commandPid: 9876, anchorPid: 9875 });
  const exit = (code: number | null, signal: NodeJS.Signals | null = null) =>
    emit({ type: "root-result", code, signal });
  async function close() {
    stub.stdout.end();
    stub.stderr.end();
    emit({ type: "closing", reason: "cancel" });
    stub.child.emit("message", { type: "custody-closed", generation: start.generation });
    stub.lineage.end();
    stub.control.push(null);
    await nextTurn();
    closeStub(stub);
  }
  return { stub, run, ready, exit, emit, close };
}

it("keeps a fast nonzero exit reported alongside readiness with explicit stdin", async () => {
  const peer = await openCommandPeer({ input: "fixture\n" });
  peer.ready();
  peer.exit(7);
  await peer.close();
  expect(await peer.run).toMatchObject({
    error: "command exited with code 7",
    failureNotificationDetail: { kind: "command-exit", exitCode: 7 },
  });
});

it.each(["root exit", "timeout"] as const)(
  "keeps captured output and the %s when cleanup expires",
  async (outcome) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const peer = await openCommandPeer({ timeoutSeconds: 1 });
    peer.ready();
    await nextTurn();
    peer.stub.stdout.write("original output");
    if (outcome === "root exit") {
      peer.exit(7);
    } else {
      await vi.advanceTimersByTimeAsync(1000);
    }
    peer.emit({ type: "closing", reason: "cancel" });
    await vi.runAllTimersAsync();
    await nextTurn();
    try {
      const result = await peer.run;
      expect(result).toMatchObject({
        error: outcome === "root exit" ? "command exited with code 7" : "command timed out",
        summary: "original output",
        diagnostics: {
          entries: expect.arrayContaining([
            expect.objectContaining({ message: expect.stringContaining("cleanup") }),
          ]),
        },
      });
    } finally {
      closeStub(peer.stub);
    }
  },
);

it("bounds failed-root output while cleanup is still running", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const peer = await openCommandPeer();
  peer.ready();
  await nextTurn();
  peer.stub.stdout.write("before exit");
  peer.exit(7);
  await vi.advanceTimersByTimeAsync(200);
  peer.stub.stdout.write("after drain");
  await peer.close();
  expect(await peer.run).toMatchObject({
    error: "command exited with code 7",
    summary: "before exit",
  });
});

it("escalates a cancelled command after the ordinary command grace period", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const controller = new AbortController();
  const peer = await openCommandPeer({ abortSignal: controller.signal });
  peer.ready();
  await nextTurn();
  controller.abort();
  try {
    const forced = () =>
      peer.stub.sendMock.mock.calls.some(
        ([m]) => typeof m === "object" && m !== null && "signal" in m && m.signal === "SIGKILL",
      );
    await vi.advanceTimersByTimeAsync(299);
    expect(forced()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(forced()).toBe(true);
  } finally {
    peer.exit(null, "SIGKILL");
    await peer.close();
    await peer.run;
  }
});
