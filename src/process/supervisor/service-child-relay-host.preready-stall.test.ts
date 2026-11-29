import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { firstMockArg } from "./adapters/child.test-support.js";
import { encodeServiceChildMessage } from "./service-child-protocol.js";
import { createServiceChildRelayAdapter } from "./service-child-relay-host.js";
import { createWritableRelayChild } from "./service-child-relay-host.test-support.js";

/**
 * Counter-evidence guard for the `readiness=none` live failure.
 *
 * The failing turn reported `readiness=none, childExited=false, commandPid=none,
 * controlEnded=true, observedError=none, elapsedMs=206` while a multi-second
 * Gateway main-thread stall ended 5 ms earlier. That was read as a *pre-readiness
 * deadline* in the anchor startup handshake that the stall consumed.
 *
 * There is no such deadline at the object: the host startup join is
 * `Promise.race([startup.ready, constructionAbortPromise])`
 * (src/process/supervisor/supervisor.ts) and `await ready` in
 * `src/process/owned-stdio.ts`; neither carries a wall-clock bound, and this
 * adapter registers no timer before `ready` (`grep -c setTimeout
 * service-child-relay-host.ts` = 0). The cleanup deadline starts only on events
 * that follow an admitted turn or its failure — a closing receipt, a startup
 * error, an explicit cancel/SIGKILL, or a control-write failure — never as a
 * pre-`ready` grace. So a stalled loop cannot expire a startup grace that does
 * not exist.
 *
 * This test pins that negative. A host loop blocked well past any plausible grace
 * must still join a late `ready` and must not kill the anchor or declare lost
 * identity while blocked. Reintroducing a pre-readiness deadline turns it red
 * (verified by mutation: a 1 s timeout that calls loseIdentity on `state ===
 * "starting"` fails this test with `anchor readiness deadline exceeded before any
 * ready`).
 */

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

/** Block the host main thread synchronously, exactly like an ESM-resolution stall. */
function blockMainThread(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

afterEach(async () => {
  vi.useRealTimers();
  await nextTurn();
  platformMock?.mockRestore();
  platformMock = undefined;
  mocks.spawn.mockReset();
  vi.restoreAllMocks();
});

it("joins a late anchor ready after a stalled host loop, without a pre-readiness deadline", async () => {
  platformMock = mockProcessPlatform("linux");
  const stub = createWritableRelayChild();
  mocks.spawn.mockReturnValue(stub.child);
  const { adapter, ready } = await createServiceChildRelayAdapter({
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
  // Track settlement so the stall window can assert `ready` is genuinely still
  // PENDING. Without this discriminator a pre-resolved `ready` would pass the
  // strong assertion below vacuously, and the guard would not exercise the join.
  let readySettled = false;
  const outcome = ready.then(
    () => {
      readySettled = true;
    },
    (error: unknown) => {
      readySettled = true;
      return error;
    },
  );
  try {
    // The anchor is admitted but has not reported readiness yet.
    expect(readySettled).toBe(false);
    expect(stub.killMock).not.toHaveBeenCalled();

    // The Gateway main thread stalls well past any plausible startup grace.
    blockMainThread(1_500);
    await nextTurn();
    await nextTurn();

    // Readiness must still be pending: the anchor never sent `ready`, so a
    // resolved promise here would mean the guard asserted nothing about the join.
    expect(readySettled).toBe(false);
    // A stalled loop is not peer inactivity: the anchor must not have been killed
    // and the host must not have declared lost identity while it was blocked.
    expect(stub.killMock).not.toHaveBeenCalled();

    // Readiness can only arrive once the loop has resumed. It must still be joined:
    // the observable state must be `readiness=observed`, never `readiness=none`.
    stub.control.push(
      encodeServiceChildMessage({
        type: "ready",
        generation,
        sequence: 1,
        commandPid: 4321,
        anchorPid: 9876,
        treeOwnership: "linux-subreaper",
      }),
    );
    await expect(ready).resolves.toBeUndefined();
    expect(adapter.pid).toBe(4321);
  } finally {
    stub.control.push(
      encodeServiceChildMessage({
        type: "closing",
        generation,
        sequence: 2,
        reason: "lineage-lost",
      }),
    );
    stub.control.push(null);
    stub.stdout.end();
    stub.stderr.end();
    stub.lineage.end();
    stub.disconnectMock();
    stub.emitExit(0);
    await outcome;
    await adapter.waitForExtinction().catch(() => undefined);
    adapter.dispose();
  }
});
