import { availableParallelism } from "node:os";
import { it, vi } from "vitest";
import { createCommandFixture, type CommandFixture } from "../helpers/command-fixture.js";

export type MacScriptFixture = CommandFixture;

export function createMacScriptTest() {
  const test = it.extend<{ mac: MacScriptFixture }>({
    mac: async ({ signal, onTestFinished }, use) => {
      await use(createCommandFixture({ signal, onTestFinished }, "tree"));
    },
  });
  test.aroundEach(async (runTest, { mac }) => {
    try {
      await runTest();
    } finally {
      await mac.lifetime.cleanup();
    }
  });
  test.beforeAll(() => {
    vi.setConfig({ maxConcurrency: Math.min(3, availableParallelism()) });
    return () => vi.resetConfig();
  });
  return test;
}
