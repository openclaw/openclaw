import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { firstMockArg } from "./adapters/child.test-support.js";
import { createServiceChildRelayAdapter } from "./service-child-relay-host.js";
import { createWritableRelayChild } from "./service-child-relay-host.test-support.js";

/**
 * Variant C (transport form), second approach point.
 *
 * PR #24 guarded the `lineage-closed` notification, but the pre-`ready` failure text
 *
 *   service child cleanup identity lost: write EPIPE
 *
 * kept appearing byte-identically. Root cause: that `lineage-closed` write is only ONE
 * of several control-write sinks. Identity loss is FIRST-WINS, so whichever write fails
 * first against the dead anchor peer preempts the richer no-receipt diagnosis. The
 * CLI-backed transport ends stdin on shutdown (`child.stdin.end()` ->
 * `sendControlMessage({type:"stdin-end"})`), so the `stdin-end` sink lands before the
 * `lineage-closed` one; the `startup-error-ack`, cancellation and worker-close sinks
 * can fire pre-`ready` too.
 *
 * A transport-close fault on that channel is not news — the close is the diagnosis and
 * `finishPosixAuthority` reports it with the full field set. These tests pin every sink.
 */

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));

const nextTurn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
let platformMock: ReturnType<typeof mockProcessPlatform> | undefined;
afterEach(async () => {
  await nextTurn();
  platformMock?.mockRestore();
  platformMock = undefined;
  mocks.spawn.mockReset();
  vi.restoreAllMocks();
});

type Sink = "stdin-end" | "startup-error-ack" | "lineage-closed" | "launch" | "worker-close";

function failWritesOn(stub: ReturnType<typeof createWritableRelayChild>, sink: Sink, error: Error) {
  const write = stub.control.write.bind(stub.control);
  vi.spyOn(stub.control, "write").mockImplementation((chunk, encoding, callback) => {
    const message: unknown = JSON.parse(chunk.toString());
    if (isRecord(message) && message.type === sink) {
      callback?.(error);
      return false;
    }
    return write(chunk, encoding, callback);
  });
}

function pushStartupError(stub: ReturnType<typeof createWritableRelayChild>) {
  const start = firstMockArg(stub.sendMock, "service start");
  if (!isRecord(start) || typeof start.generation !== "string") {
    throw new Error("Expected an admitted Linux service generation");
  }
  stub.control.push(
    Buffer.from(
      `${JSON.stringify({
        type: "startup-error",
        generation: start.generation,
        sequence: 1,
        anchorPid: 4242,
        error: "anchor exited with code 1 before ready: unspecified",
      })}\n`,
    ),
  );
}

function pushPrepared(stub: ReturnType<typeof createWritableRelayChild>) {
  const start = firstMockArg(stub.sendMock, "service prepare");
  if (!isRecord(start) || typeof start.generation !== "string") {
    throw new Error("Expected an admitted remote preparation identity");
  }
  stub.control.push(
    Buffer.from(
      `${JSON.stringify({ type: "prepared", generation: start.generation, sequence: 1 })}\n`,
    ),
  );
}

async function death(
  stub: ReturnType<typeof createWritableRelayChild>,
  drive: () => void,
  options: { startupError?: boolean } = {},
) {
  if (options.startupError) {
    pushStartupError(stub);
    await nextTurn();
  }
  drive();
  await nextTurn();
  await nextTurn();
  stub.control.destroy();
  await nextTurn();
  stub.lineage.end();
  await nextTurn();
  stub.disconnectMock();
  stub.emitExit(1);
  await nextTurn();
}

const rawEpipe = () =>
  Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" });

it("keeps the pre-ready diagnosis when the stdin-end control write fails with EPIPE", async () => {
  platformMock = mockProcessPlatform("linux");
  const stub = createWritableRelayChild();
  Object.defineProperty(stub.child, "pid", { value: 4242, configurable: true });
  mocks.spawn.mockReturnValue(stub.child);
  failWritesOn(stub, "stdin-end", rawEpipe());

  const { adapter, ready } = await createServiceChildRelayAdapter({
    command: "synthetic-command",
    args: [],
    stdinMode: "pipe-open",
    oomScoreWrapperSelected: false,
    terminateOnHostLoss: true,
  });
  // A CLI-backed transport ends stdin during shutdown, before the lineage EOF.
  await death(stub, () => adapter.stdin!.end());
  const error = await ready.then(
    () => {
      throw new Error("Expected startup to fail");
    },
    (failure: unknown) => failure as Error,
  );
  expect(error.message).not.toContain("identity lost: write EPIPE");
  expect(error.message).toContain("anchor channel closed without a matching closing receipt");
  expect(error.message).toContain("readiness=none");
});

it("keeps the pre-ready diagnosis when the control socket itself fails with EPIPE", async () => {
  // A real pipe write that hits EPIPE also destroys the socket with that error, so the
  // fault reaches `controlError` even when every write sink is guarded.
  platformMock = mockProcessPlatform("linux");
  const stub = createWritableRelayChild();
  Object.defineProperty(stub.child, "pid", { value: 4242, configurable: true });
  mocks.spawn.mockReturnValue(stub.child);

  const { ready } = await createServiceChildRelayAdapter({
    command: "synthetic-command",
    args: [],
    stdinMode: "pipe-closed",
    oomScoreWrapperSelected: false,
  });
  await death(stub, () => stub.control.destroy(rawEpipe()));
  const error = await ready.then(
    () => {
      throw new Error("Expected startup to fail");
    },
    (failure: unknown) => failure as Error,
  );
  expect(error.message).not.toContain("identity lost: write EPIPE");
  expect(error.message).toContain("anchor channel closed without a matching closing receipt");
  expect(error.message).toContain("readiness=none");
  expect(error.message).toContain("observedError=control");
});

it("keeps the pre-ready diagnosis when the startup-error-ack write fails with EPIPE", async () => {
  platformMock = mockProcessPlatform("linux");
  const stub = createWritableRelayChild();
  Object.defineProperty(stub.child, "pid", { value: 4242, configurable: true });
  mocks.spawn.mockReturnValue(stub.child);
  failWritesOn(stub, "startup-error-ack", rawEpipe());

  const { adapter } = await createServiceChildRelayAdapter({
    command: "synthetic-command",
    args: [],
    stdinMode: "pipe-closed",
    oomScoreWrapperSelected: false,
  });
  // The anchor reports its own pre-ready death (PR #23); the host acks on a dead peer.
  await death(stub, () => {}, { startupError: true });
  const cleanup = await adapter.waitForExtinction().then(
    () => new Error("expected failure"),
    (failure: unknown) => failure as Error,
  );
  expect(cleanup.message).not.toContain("identity lost: write EPIPE");
  expect(cleanup.message).toContain("anchor channel closed without a matching closing receipt");
  expect(cleanup.message).toContain("observedError=none");
});

it("still charges a non-transport startup-error-ack failure as identity loss", async () => {
  platformMock = mockProcessPlatform("linux");
  const stub = createWritableRelayChild();
  Object.defineProperty(stub.child, "pid", { value: 4242, configurable: true });
  mocks.spawn.mockReturnValue(stub.child);
  failWritesOn(
    stub,
    "startup-error-ack",
    Object.assign(new Error("synthetic ack refusal"), { code: "EIO" }),
  );

  const { adapter } = await createServiceChildRelayAdapter({
    command: "synthetic-command",
    args: [],
    stdinMode: "pipe-closed",
    oomScoreWrapperSelected: false,
  });
  await death(stub, () => {}, { startupError: true });
  const cleanup = await adapter.waitForExtinction().then(
    () => new Error("expected failure"),
    (failure: unknown) => failure as Error,
  );
  expect(cleanup.message).toContain("identity lost: synthetic ack refusal");
});

it("keeps the pre-ready diagnosis when the launch control write fails with EPIPE", async () => {
  platformMock = mockProcessPlatform("linux");
  const stub = createWritableRelayChild();
  Object.defineProperty(stub.child, "pid", { value: 4242, configurable: true });
  mocks.spawn.mockReturnValue(stub.child);
  failWritesOn(stub, "launch", rawEpipe());

  const { ready } = await createServiceChildRelayAdapter({
    command: "synthetic-command",
    args: [],
    stdinMode: "pipe-closed",
    oomScoreWrapperSelected: false,
    // The relay host issues this write the moment the anchor reports `prepared`,
    // still pre-`ready`, so a peer-already-gone failure is the same first-wins class.
    initiateSpawn(launch) {
      return launch();
    },
  });
  await death(stub, () => pushPrepared(stub));
  const error = await ready.then(
    () => {
      throw new Error("Expected startup to fail");
    },
    (failure: unknown) => failure as Error,
  );
  expect(error.message).not.toContain("write EPIPE");
  expect(error.message).toContain("anchor channel closed without a matching closing receipt");
  expect(error.message).toContain("readiness=none");
});

async function reachActiveWorker(stub: ReturnType<typeof createWritableRelayChild>) {
  const { adapter, ready } = await createServiceChildRelayAdapter({
    command: "synthetic-command",
    args: [],
    stdinMode: "pipe-closed",
    oomScoreWrapperSelected: false,
    ownedWorker: true,
    env: {},
    cleanupBinding: {
      databasePath: "/synthetic/state.sqlite",
      externallySupervised: false,
      launchId: "synthetic-worker",
      planHash: "a".repeat(64),
      supervisor: { pid: 101, startTime: 1 },
    },
  });
  const start = firstMockArg(stub.sendMock, "service start");
  if (!isRecord(start) || typeof start.generation !== "string") {
    throw new Error("Expected an admitted Linux service generation");
  }
  stub.control.push(
    Buffer.from(
      `${JSON.stringify({
        type: "ready",
        generation: start.generation,
        sequence: 1,
        commandPid: 1234,
        anchorPid: 1235,
      })}\n`,
    ),
  );
  await ready;
  return adapter;
}

it("does not charge a transport-close worker-close write as identity loss", async () => {
  platformMock = mockProcessPlatform("linux");
  const stub = createWritableRelayChild();
  mocks.spawn.mockReturnValue(stub.child);
  const adapter = await reachActiveWorker(stub);
  const errors: Error[] = [];
  adapter.onError((error) => errors.push(error));
  failWritesOn(stub, "worker-close", rawEpipe());

  adapter.closeStartGate?.();
  await nextTurn();
  await nextTurn();

  expect(errors.map((error) => error.message)).not.toContainEqual(
    expect.stringContaining("worker startup channel could not be closed"),
  );
});

it("still charges a non-transport worker-close failure as identity loss", async () => {
  platformMock = mockProcessPlatform("linux");
  const stub = createWritableRelayChild();
  mocks.spawn.mockReturnValue(stub.child);
  const adapter = await reachActiveWorker(stub);
  const errors: Error[] = [];
  adapter.onError((error) => errors.push(error));
  failWritesOn(
    stub,
    "worker-close",
    Object.assign(new Error("synthetic close refusal"), { code: "EIO" }),
  );

  adapter.closeStartGate?.();
  await nextTurn();
  await nextTurn();

  expect(errors.map((error) => error.message)).toContainEqual(
    expect.stringContaining("worker startup channel could not be closed"),
  );
});
