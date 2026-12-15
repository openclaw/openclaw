import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mocks,
  receiveHello,
  resetRunnerTestState,
  withReadyNodeHost,
} from "./runner.test-support.js";

describe("node runner release lease", () => {
  beforeEach(() => {
    resetRunnerTestState();
    mocks.useFakeRuntime = true;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("holds the running package release lease for the node host lifetime and drops it on shutdown", async () => {
    const releaseLease = vi.fn();
    mocks.acquirePackageReleaseLease.mockReturnValueOnce(releaseLease);

    await withReadyNodeHost(async ({ running, stop }) => {
      await vi.waitFor(() => expect(mocks.acquirePackageReleaseLease).toHaveBeenCalledTimes(1));
      // A running node host keeps loading files from its release, so the lease stays held.
      expect(releaseLease).not.toHaveBeenCalled();
      stop();
      await running;
      expect(releaseLease).toHaveBeenCalledTimes(1);
    });
  });

  it("does not fail a clean shutdown when the lease unlink throws", async () => {
    // A failed unlink (e.g. Windows EPERM on a mapped native module) must not turn an
    // otherwise-clean restart handoff into a non-zero exit: the supervisor only starts an
    // accepted candidate after a clean child exit, and a lease left by an exited process is
    // already reclaimable. Before the fix this rethrew from the finally and set exit code 1.
    const releaseLease = vi.fn(() => {
      throw Object.assign(new Error("EPERM: lease unlink failed"), { code: "EPERM" });
    });
    mocks.acquirePackageReleaseLease.mockReturnValueOnce(releaseLease);

    await withReadyNodeHost(
      async ({ running, options }) => {
        receiveHello(options);
        // A clean exit still reports connected; a lease-unlink failure must not flip it.
        await expect(running).resolves.toEqual({ connected: true });
        expect(releaseLease).toHaveBeenCalledTimes(1);
      },
      { stopAfterFirstConnect: true },
    );
  });
});
