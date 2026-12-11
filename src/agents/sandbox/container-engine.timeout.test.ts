import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { DOCKER_SANDBOX_ENGINE, execContainerRaw } from "./container-engine.js";
import { writeFakeContainerExecutable } from "./container-engine.scope.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("execContainerRaw timeout errors", () => {
  it.skipIf(process.platform === "win32")(
    "throws SandboxCommandTimeoutError naming only the verb without leaking mounted args",
    async () => {
      const directory = tempDirs.make("openclaw-container-timeout-");
      writeFakeContainerExecutable(directory, "docker", "setTimeout(() => {}, 10_000);");
      vi.stubEnv("PATH", `${directory}${path.delimiter}${process.env.PATH ?? ""}`);

      const err = await execContainerRaw(
        DOCKER_SANDBOX_ENGINE,
        ["exec", "-e", "SECRET_TOKEN=super-secret-value", "box-1", "sleep", "10"],
        { signal: AbortSignal.timeout(80) },
      ).catch((error: unknown) => error);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe("SandboxCommandTimeoutError");
      expect((err as { code?: string }).code).toBe("SANDBOX_COMMAND_TIMEOUT");
      expect((err as Error).message).toBe("Docker sandbox exec timed out");
      expect((err as Error).message).not.toContain("super-secret-value");
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps generic AbortError for non-timeout aborts",
    async () => {
      const directory = tempDirs.make("openclaw-container-abort-");
      writeFakeContainerExecutable(directory, "docker", "setTimeout(() => {}, 10_000);");
      vi.stubEnv("PATH", `${directory}${path.delimiter}${process.env.PATH ?? ""}`);

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);

      const err = await execContainerRaw(DOCKER_SANDBOX_ENGINE, ["ps"], {
        signal: controller.signal,
      }).catch((error: unknown) => error);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe("AbortError");
      expect((err as Error).message).toBe("Aborted");
    },
  );
});
