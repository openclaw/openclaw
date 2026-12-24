import { expect, it } from "vitest";
import {
  createPluginCache,
  preparePluginCacheFact,
  retirePluginCache,
  withPluginCache,
} from "../../../plugins/plugin-cache.js";
import { PluginInventoryRetiredError } from "../../../plugins/plugin-instance-error.js";
import { isPreparedModelRuntimePublicationSupersededError } from "../../prepared-model-runtime.errors.js";
import { useContextEngineAttemptHarness } from "./attempt-context-engine.test-support.js";

const { hoisted, runAttempt } = useContextEngineAttemptHarness("agent:main:inventory-retired");

async function attemptFailure(buildTools: () => Promise<unknown>) {
  hoisted.createOpenClawCodingToolsMock.mockImplementation(buildTools as never);
  return await runAttempt({ attemptOverrides: { disableTools: false, trigger: "user" } }).then(
    () => undefined,
    (error: unknown) => error,
  );
}

it("hands an attempt whose tools read a retired plugin cache to the runtime refresh", async () => {
  const cache = createPluginCache();
  const facts = new Map();
  await preparePluginCacheFact(cache, facts, "mode", async () => "admitted");
  await retirePluginCache(cache);

  const failure = await attemptFailure(() =>
    withPluginCache(cache, () => preparePluginCacheFact(cache, facts, "mode", async () => "next")),
  );

  expect(isPreparedModelRuntimePublicationSupersededError(failure)).toBe(true);
  expect((failure as Error).cause).toBeInstanceOf(PluginInventoryRetiredError);
});

it("leaves a cancellation during tool preparation as a cancellation", async () => {
  const cancellation = new DOMException("This operation was aborted", "AbortError");

  const failure = await attemptFailure(async () => {
    throw cancellation;
  });

  expect(failure).toBe(cancellation);
  expect(isPreparedModelRuntimePublicationSupersededError(failure)).toBe(false);
});
