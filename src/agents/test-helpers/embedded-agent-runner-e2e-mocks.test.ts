import { expect, it, vi } from "vitest";

it("installs runner mocks without evaluating the prepared runtime owner", async () => {
  // mock-isolation: fail at the import boundary that used to re-enter pending runner mocks.
  vi.doMock("../prepared-model-runtime.owner.js", () => {
    throw new Error("Runner fixtures must not evaluate the prepared runtime owner");
  });
  try {
    const { installEmbeddedRunnerBaseE2eMocks } =
      await import("./embedded-agent-runner-e2e-mocks.js");
    installEmbeddedRunnerBaseE2eMocks();
    const { preparedModelRuntimeConfigsMatch } = await import("../prepared-model-runtime.js");
    const config = { agents: { defaults: { workspace: "one" } } };
    const unhashable = {
      get agents(): never {
        throw new Error("not a config value");
      },
    };
    expect(preparedModelRuntimeConfigsMatch(config, structuredClone(config))).toBe(true);
    expect(preparedModelRuntimeConfigsMatch(config, {})).toBe(false);
    expect(preparedModelRuntimeConfigsMatch(config, unhashable)).toBe(false);
    expect(preparedModelRuntimeConfigsMatch(unhashable, unhashable)).toBe(true);
  } finally {
    vi.doUnmock("../prepared-model-runtime.js");
    vi.doUnmock("../prepared-model-runtime.owner.js");
  }
});
