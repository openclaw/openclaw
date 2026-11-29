import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { firstMockArg } from "./adapters/child.test-support.js";
import {
  createServiceChildRelayAdapter,
  createWritableRelayChild,
} from "./service-child-relay-host.test-support.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));

let platformMock: ReturnType<typeof mockProcessPlatform> | undefined;
const nextTurn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
afterEach(async () => {
  vi.useRealTimers();
  await nextTurn();
  platformMock?.mockRestore();
  platformMock = undefined;
  mocks.spawn.mockReset();
  vi.restoreAllMocks();
});

async function startPreReadinessFailure(
  pid: number | undefined,
  closeControl: (stub: ReturnType<typeof createWritableRelayChild>) => void,
) {
  platformMock = mockProcessPlatform("linux");
  const stub = createWritableRelayChild();
  if (pid !== undefined) {
    // In linux-subreaper mode the host observes the direct child as the anchor.
    Object.defineProperty(stub.child, "pid", { value: pid, configurable: true });
  }
  mocks.spawn.mockReturnValue(stub.child);
  const starting = createServiceChildRelayAdapter({
    command: "synthetic-command",
    args: [],
    stdinMode: "pipe-closed",
    oomScoreWrapperSelected: false,
  });
  const start = firstMockArg(stub.sendMock, "service start");
  if (!isRecord(start) || typeof start.generation !== "string") {
    throw new Error("Expected an admitted Linux service generation");
  }
  await nextTurn();
  closeControl(stub);
  const error = await starting.then(
    () => {
      throw new Error("Expected startup to fail");
    },
    (failure: unknown) => failure,
  );
  return { stub, generation: start.generation, message: (error as Error).message };
}

it("carries the anchor's pre-readiness stderr reason into the missing-receipt line", async () => {
  // The anchor's own reason is not a process/control error nor lineage EOF, so the
  // failure line otherwise reports `observedError=none` and the cause is lost. The
  // anchor writes it to the stderr it shares with the relay, which strips its own
  // duplicate writers; the host captures the first pre-`ready` line and names it.
  const { message } = await startPreReadinessFailure(undefined, (child) => {
    child.stderr.write(
      "openclaw: service child group anchor exiting with code 1 before ready: unspecified\n",
    );
    child.control.push(null);
    child.lineage.end();
    child.disconnectMock();
    setImmediate(() => child.emitExit(1));
  });
  expect(message).toContain("observedError=none");
  expect(message).toContain("exitCode=1");
  expect(message).toContain(
    'anchorStderr="openclaw: service child group anchor exiting with code 1 before ready: unspecified"',
  );
});

it("reports anchorStderr=none when the anchor wrote no pre-readiness line", async () => {
  const { message } = await startPreReadinessFailure(undefined, (child) => {
    child.control.push(null);
    child.lineage.end();
    child.disconnectMock();
    setImmediate(() => child.emitExit(1));
  });
  expect(message).toContain("anchorStderr=none");
});

it("reports readiness and ancestry when the linux anchor channel closes before its receipt", async () => {
  // Die BEFORE any `ready`: the channel closes clean EOF with no error, and the
  // anchor exits with code 1 a few ms after writing its final control byte.
  const { stub, generation, message } = await startPreReadinessFailure(undefined, (child) => {
    child.control.push(null);
    child.lineage.end();
    child.disconnectMock();
    setImmediate(() => child.emitExit(1));
  });
  try {
    expect(message).toContain("anchor channel closed without a matching closing receipt");
    // The pre-readiness death and the runtime facts must reach the caller.
    expect(message).toContain("readiness=none");
    expect(message).toContain("childExited=true");
    // The anchor's own exit separates a crash from a transport split.
    expect(message).toContain("anchorExited=true");
    expect(message).toContain("exitCode=1");
    expect(message).toContain("exitSignal=none");
    expect(message).toContain("anchorAlive=false");
    expect(message).toContain("observedError=none");
    expect(message).toContain("controlEnded=true");
    expect(message).toContain("controlEnd=eof");
    expect(message).toContain("lineageEnded=");
    expect(message).toContain("elapsedMs=");
    expect(message).toContain("treeOwnership=linux-subreaper");
    expect(message).toContain("commandPid=none");
    expect(message).toContain(`generation=${generation}`);
  } finally {
    stub.control.destroy();
    stub.lineage.destroy();
    stub.disconnectMock();
    stub.emitExit(1);
  }
});

it("reports a live anchor when the channel closes and no exit arrives in the window", async () => {
  // The control channel has broken, but the anchor is still alive: a transport
  // split, not a crash. The bounded exit wait must expire and the liveness probe
  // must report the anchor as alive.
  const { stub, message } = await startPreReadinessFailure(process.pid, (child) => {
    child.control.push(null);
  });
  try {
    expect(message).toContain("anchor channel closed without a matching closing receipt");
    expect(message).toContain("readiness=none");
    expect(message).toContain("anchorExited=false");
    expect(message).toContain("exitCode=none");
    expect(message).toContain("exitSignal=none");
    expect(message).toContain("anchorAlive=true");
    expect(message).toContain("observedError=none");
    expect(message).toContain("controlEnd=eof");
    expect(message).toContain("treeOwnership=linux-subreaper");
    expect(message).toContain("commandPid=none");
  } finally {
    stub.control.destroy();
    stub.lineage.destroy();
    stub.disconnectMock();
    stub.emitExit(0);
  }
});
