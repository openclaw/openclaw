import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import * as processExecution from "../process/exec.js";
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

async function openCommandPeer({
  abortSignal,
  ...payload
}: { input?: string; abortSignal?: AbortSignal; timeoutSeconds?: number } = {}) {
  mockProcessPlatform("linux");
  const launched = createDeferred<ReturnType<typeof relayPeer>>();
  const controlMessage = vi.fn<(message: ServiceChildControlMessage) => void>();
  let peer: ReturnType<typeof relayPeer>;
  const stub = createWritableRelayChild((chunk: Buffer, _encoding, done) => {
    const message: ServiceChildControlMessage = JSON.parse(chunk.toString());
    controlMessage(message);
    if (message.type === "launch") {
      launched.resolve(peer);
    }
    done();
  });
  const send = stub.sendMock.getMockImplementation()!;
  stub.sendMock.mockImplementationOnce((...args) => {
    peer = relayPeer(stub);
    peer.emit({ type: "prepared" });
    return send(...args);
  });
  vi.spyOn(spawn, "spawnProcess").mockReturnValueOnce(stub.child);
  const run = runCronCommandJob({
    job: cronTestJob({
      id: "relay-fixture",
      payload: { kind: "command", argv: ["fixture-command"], ...payload },
    }),
    abortSignal,
  });
  const { emit } = await awaitGateBeforeSettlement(
    launched.promise,
    run,
    "Command settled before launch",
  );
  const ready = () => emit({ type: "ready", commandPid: 9876, anchorPid: 9875 });
  const exit = (code: number | null, signal: NodeJS.Signals | null = null) =>
    emit({ type: "root-result", code, signal });
  async function close(afterReaping?: () => Promise<void>) {
    stub.stdout.end();
    stub.stderr.end();
    emit({ type: "closing", reason: "cancel" });
    await afterReaping?.();
    stub.lineage.end();
    stub.control.push(null);
    await nextTurn();
    closeStub(stub);
  }
  return { stub, run, ready, exit, emit, close, controlMessage };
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
    onTestFinished(() => closeStub(peer.stub));
    peer.ready();
    await nextTurn();
    peer.stub.stdout.write("original output");
    if (outcome === "root exit") {
      peer.exit(7);
      await vi.advanceTimersByTimeAsync(200);
      peer.stub.stdout.write("after drain");
    } else {
      await vi.advanceTimersByTimeAsync(1000);
    }
    peer.emit({ type: "closing", reason: "cancel" });
    await vi.runAllTimersAsync();
    await nextTurn();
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
  },
);

it("escalates a cancelled command after the ordinary command grace period", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const controller = new AbortController();
  const peer = await openCommandPeer({ abortSignal: controller.signal });
  peer.ready();
  await nextTurn();
  controller.abort();
  const force = expect.objectContaining({ type: "cancel", signal: "SIGKILL" });
  try {
    await vi.advanceTimersByTimeAsync(299);
    expect(peer.controlMessage).not.toHaveBeenCalledWith(force);
    await vi.advanceTimersByTimeAsync(1);
    expect(peer.controlMessage).toHaveBeenCalledWith(force);
  } finally {
    peer.exit(null, "SIGKILL");
    await peer.close();
    await peer.run;
  }
});

it("keeps TERM cleanup cooperative when the reaped tree's relay retires late", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const execute = vi.spyOn(processExecution, "runCommandWithTimeout");
  const controller = new AbortController();
  const peer = await openCommandPeer({ abortSignal: controller.signal });
  peer.ready();
  await nextTurn();
  controller.abort();
  peer.exit(null, "SIGTERM");
  await peer.close(async () => {
    await nextTurn();
    await vi.advanceTimersByTimeAsync(300);
    expect(peer.controlMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "cancel", signal: "SIGKILL" }),
    );
  });
  await peer.run;
  expect(await execute.mock.results[0]?.value).toMatchObject({ cleanup: "cooperative" });
});
