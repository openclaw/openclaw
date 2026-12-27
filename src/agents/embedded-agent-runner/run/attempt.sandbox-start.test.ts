import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { toSandboxProvisioningError } from "../../sandbox/provisioning-error.js";
import { createSandboxTestContext } from "../../sandbox/test-fixtures.js";
import {
  cleanupTempPaths,
  createContextEngineAttemptRunner,
  createContextEngineBootstrapAndAssemble,
  getHoisted,
  preloadRunEmbeddedAttemptForTests,
  resetEmbeddedAttemptHarness,
} from "./attempt-spawn-workspace.test-support.js";

const tempPaths: string[] = [];

beforeAll(async () => await preloadRunEmbeddedAttemptForTests());
beforeEach(() => resetEmbeddedAttemptHarness());
afterEach(async () => await cleanupTempPaths(tempPaths));

it.each([undefined, "no space left on device"])(
  "ends the turn with the container's start failure (failure=%s)",
  async (message) => {
    const prompt = vi.fn(async () => {});
    getHoisted().resolveSandboxContextMock.mockResolvedValue(
      createSandboxTestContext({
        overrides: {
          readStartFailure: () =>
            message ? toSandboxProvisioningError(new Error(message), "podman") : undefined,
        },
      }),
    );
    const run = createContextEngineAttemptRunner({
      contextEngine: createContextEngineBootstrapAndAssemble(),
      sessionKey: "agent:main:main",
      sessionPrompt: prompt,
      attemptOverrides: { config: { agents: { defaults: { sandbox: { mode: "all" } } } } },
      tempPaths,
    });
    if (message) {
      await expect(run).rejects.toThrow(message);
    } else {
      await run;
    }
    expect(getHoisted().resolveSandboxContextMock).toHaveBeenCalledOnce();
    expect(prompt).toHaveBeenCalledOnce();
  },
);
