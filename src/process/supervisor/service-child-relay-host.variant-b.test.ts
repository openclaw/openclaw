import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { firstMockArg } from "./adapters/child.test-support.js";
import { createServiceChildRelayAdapter } from "./service-child-relay-host.js";
import { createWritableRelayChild } from "./service-child-relay-host.test-support.js";

/**
 * Variant B of the pre-`ready` live failure (boot 11:42Z, build 1f0cf4406):
 *
 *   service child cleanup identity lost: service child control pipe is closed
 *
 * ...with NO `readiness=`/`anchorPid=` diagnosis, while Variant A on the SAME
 * code path (anchor channel closed without a matching closing receipt) carries
 * the full field set.
 *
 * Object-level cause: a control channel that closes WITHOUT a clean EOF drives
 * `finishPosixAuthority`, which now (PR #21) waits a bounded window for the
 * anchor exit before building its message. Inside that window the lineage reader
 * can hit EOF while the state is still `starting`; its `lineage-closed`
 * notification then writes to the already-closed control pipe and rejects with
 * `service child control pipe is closed` (spawn-broker/relay-integration.ts).
 * That catch calls `loseIdentity(...)`, and identity loss is FIRST-WINS
 * (service-child-relay-host.ts), so the bare write failure preempts the richer
 * missing-receipt line that the authority-close path would have produced.
 *
 * This test pins the desired outcome: the Variant-B event must still report the
 * pre-ready anchor state (`readiness=none`, the anchor pid), never only the bare
 * pipe message.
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
afterEach(async () => {
  vi.useRealTimers();
  await nextTurn();
  platformMock?.mockRestore();
  platformMock = undefined;
  mocks.spawn.mockReset();
  vi.restoreAllMocks();
});

it("reports the pre-ready anchor state when the control pipe closes before a lineage EOF", async () => {
  platformMock = mockProcessPlatform("linux");
  const anchorPid = 4242;
  const stub = createWritableRelayChild();
  Object.defineProperty(stub.child, "pid", { value: anchorPid, configurable: true });
  mocks.spawn.mockReturnValue(stub.child);
  const { ready } = await createServiceChildRelayAdapter({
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
  // The control channel closes WITHOUT a clean EOF (destroyed), which drives the
  // authority-close path and its bounded anchor-exit observation window.
  stub.control.destroy();
  await nextTurn();
  await nextTurn();
  // The lineage reader then EOFs while the state is still `starting`, so the
  // lineage-closed notification targets the already-closed control pipe.
  stub.lineage.end();
  await nextTurn();
  await nextTurn();
  stub.disconnectMock();
  stub.emitExit(1);

  const error = await ready.then(
    () => {
      throw new Error("Expected startup to fail");
    },
    (failure: unknown) => failure as Error,
  );
  // The rich pre-ready diagnosis must win, not the bare pipe-write message.
  expect(error.message).toContain("anchor channel closed without a matching closing receipt");
  expect(error.message).toContain("readiness=none");
  expect(error.message).toContain(`anchorPid=${anchorPid}`);
  expect(error.message).toContain("anchorExited=true");
  expect(error.message).toContain("commandPid=none");
});
