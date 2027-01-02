import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { createHookRunnerWithRegistry } from "../../../plugins/hooks.test-fixtures.js";
import {
  createPluginCache,
  preparePluginCacheFact,
  retirePluginCache,
  withPluginCache,
} from "../../../plugins/plugin-cache.js";
import { PluginInventoryRetiredError } from "../../../plugins/plugin-instance-error.js";
import { isPreparedModelRuntimePublicationSupersededError } from "../../prepared-model-runtime.errors.js";
import { createSandboxTestContext } from "../../sandbox/test-fixtures.js";
import { useContextEngineAttemptHarness } from "./attempt-context-engine.test-support.js";

const { hoisted, runAttempt } = useContextEngineAttemptHarness("agent:main:inventory-retired");

it("lets a sandbox-required plugin admit a prepared sandbox", async () => {
  hoisted.resolveSandboxContextMock.mockResolvedValue(createSandboxTestContext());
  const gate = vi.fn(async (_event: unknown, ctx: unknown) =>
    isRecord(ctx) && ctx.sandboxed === true
      ? { outcome: "pass" as const }
      : { outcome: "block" as const, reason: "Sandbox required" },
  );
  const { runner } = createHookRunnerWithRegistry([
    { hookName: "before_agent_run", handler: gate },
  ]);
  hoisted.getGlobalHookRunnerMock.mockReturnValue(runner);
  const sessionPrompt = vi.fn(async () => {});
  await runAttempt({
    attemptOverrides: {
      config: { agents: { defaults: { sandbox: { mode: "all" } } } },
      sessionPersistence: "detached",
    },
    sessionPrompt,
  });
  expect(gate.mock.calls[0]?.[1]).toMatchObject({ sandboxed: true });
  expect(sessionPrompt).toHaveBeenCalledOnce();
});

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
