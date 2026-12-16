import { expect, it, vi } from "vitest";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { maybeNotifyOnExit } from "./bash-tools.exec-notify.js";

const logInfo = vi.hoisted(() => vi.fn());
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logInfo,
}));

it("logs a stopped exec as a skipped armed wake only when its result promised one", async () => {
  const stop = async (id: string, notifyOnExitEmptySuccess: boolean) => {
    const process = createProcessSessionFixture({ id, backgrounded: true });
    Object.assign(process, {
      sessionKey: "agent:main:main",
      notifyOnExitEmptySuccess,
      exitReason: "manual-cancel",
      exitCode: 143,
    });
    await maybeNotifyOnExit(process, "failed", false);
  };

  await stop("promised", true);
  await stop("manual-collection", false);

  expect(logInfo.mock.calls.map(([line]) => line)).toEqual([
    "exec: armed exit wake for promised skipped (normal session; stopped by request).",
  ]);
});
