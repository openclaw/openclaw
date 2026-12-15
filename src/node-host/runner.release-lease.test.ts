import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mocks, resetRunnerTestState, withReadyNodeHost } from "./runner.test-support.js";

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
});
