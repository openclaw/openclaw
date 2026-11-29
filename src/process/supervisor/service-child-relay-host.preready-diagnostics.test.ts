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

it("reports readiness and ancestry when the linux anchor channel closes before its receipt", async () => {
  platformMock = mockProcessPlatform("linux");
  const stub = createWritableRelayChild();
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
  const generation = start.generation;
  try {
    await nextTurn();
    // Die BEFORE any `ready`: the channel closes EOF with no error and no receipt.
    stub.control.destroy();
    stub.lineage.end();
    stub.disconnectMock();
    stub.emitExit(1);
    const error = await starting.then(
      () => {
        throw new Error("Expected startup to fail");
      },
      (failure: unknown) => failure,
    );
    const message = (error as Error).message;
    expect(message).toContain("anchor channel closed without a matching closing receipt");
    // The pre-readiness death and the runtime facts must reach the caller.
    expect(message).toContain("readiness=none");
    expect(message).toContain("childExited=true");
    expect(message).toContain("exitCode=1");
    expect(message).toContain("observedError=none");
    expect(message).toContain("controlEnded=");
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
