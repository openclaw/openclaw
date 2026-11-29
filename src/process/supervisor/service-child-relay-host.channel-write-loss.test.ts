import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { firstMockArg } from "./adapters/child.test-support.js";
import { createServiceChildRelayAdapter } from "./service-child-relay-host.js";
import { createWritableRelayChild } from "./service-child-relay-host.test-support.js";

/**
 * Variant C of the pre-`ready` live failure (fresh boot, build a9b6b335d + PR #23):
 *
 *   service child cleanup identity lost: write EPIPE; stdio startup cleanup also
 *   did not confirm closure, so restart the Gateway before retrying
 *
 * ...with NO `readiness=`/`anchorPid=` diagnosis and NO `anchorStderr=` field.
 *
 * Object-level cause this file pins: the PR #22 guard
 * (`service-child-relay-host.ts` — `notificationIsAuthoritative =
 * useWindowsJobAnchor || (control !== null && !control.destroyed)`) only
 * suppresses the `lineage-closed` notification when the control pipe is ALREADY
 * marked destroyed. When the anchor peer dies while the local socket is not yet
 * marked destroyed, the very same notification write completes with a raw errno
 * write failure (`write EPIPE`) and is still treated as authoritative, so the
 * bare transport message preempts the richer missing-receipt line that
 * `finishPosixAuthority` would have produced. Identity loss is FIRST-WINS.
 *
 * The desired outcome (mirroring the Variant-B contract): the pre-ready state
 * must still be reported, never only the bare `write EPIPE`.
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

it("keeps the pre-ready diagnosis when a still-open control pipe write fails with EPIPE", async () => {
  platformMock = mockProcessPlatform("linux");
  const anchorPid = 4242;
  const stub = createWritableRelayChild();
  Object.defineProperty(stub.child, "pid", { value: anchorPid, configurable: true });
  mocks.spawn.mockReturnValue(stub.child);

  // The control pipe is NOT destroyed (the local socket looks open), but the peer
  // anchor is gone, so the completion callback reports the raw errno write failure.
  const write = stub.control.write.bind(stub.control);
  vi.spyOn(stub.control, "write").mockImplementation((chunk, encoding, callback) => {
    const message: unknown = JSON.parse(chunk.toString());
    if (isRecord(message) && message.type === "lineage-closed") {
      callback?.(Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" }));
      return false;
    }
    return write(chunk, encoding, callback);
  });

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

  // The lineage reader EOFs while the state is still `starting` and the local
  // control socket is NOT yet marked destroyed, so the lineage-closed
  // notification is attempted on that still-open pipe and fails at the transport
  // with EPIPE (the peer anchor is already gone).
  stub.lineage.end();
  await nextTurn();
  await nextTurn();

  // The peer death then surfaces locally as a control close, which drives the
  // authority-close path that carries the full pre-ready diagnosis.
  stub.control.destroy();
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
  // The rich pre-ready diagnosis must win, not the bare transport message.
  expect(error.message).not.toContain("identity lost: write EPIPE");
  expect(error.message).toContain("anchor channel closed without a matching closing receipt");
  expect(error.message).toContain("readiness=none");
  expect(error.message).toContain(`anchorPid=${anchorPid}`);
});
