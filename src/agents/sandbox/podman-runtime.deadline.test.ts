import { expect, it, vi } from "vitest";
import { DOCKER_SANDBOX_ENGINE } from "./container-engine.js";
import { assertDockerPersistentTargetCurrent } from "./docker-persistent-target.js";
import { validateSandboxContainerEngineTarget } from "./podman-runtime.js";
vi.mock(import("./docker-persistent-target.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  assertDockerPersistentTargetCurrent: vi.fn(),
}));
it.each([true, false])(
  "classifies only a Docker validator-owned timeout (expired: %s)",
  async (expired) => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const error = Object.assign(new Error("private endpoint"), { name: "AbortError" });
    try {
      vi.mocked(assertDockerPersistentTargetCurrent).mockImplementationOnce(
        async (target, signal) => {
          expect(target).toEqual({
            kind: "docker",
            daemonId: "test",
            endpoint: "unix:///fixture/docker.sock",
          });
          expect(signal).toBe(deadline.signal);
          if (expired) {
            deadline.abort(new DOMException("deadline", "TimeoutError"));
          }
          throw error;
        },
      );
      await expect(
        validateSandboxContainerEngineTarget(DOCKER_SANDBOX_ENGINE, {
          key: "docker:test",
          globalArgs: ["--host", "unix:///fixture/docker.sock"],
        }),
      ).rejects.toBe(error);
      expect(timeout).toHaveBeenCalledWith(30000);
      if (expired) {
        expect(error).toMatchObject({ sandboxDaemonFailure: "SANDBOX_DOCKER_DAEMON" });
      } else {
        expect(error).not.toHaveProperty("sandboxDaemonFailure");
      }
    } finally {
      timeout.mockRestore();
    }
  },
);
