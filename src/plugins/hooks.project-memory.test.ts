import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createHookRunner } from "./hooks.js";
import { KNOWLEDGE_INDEX_REGISTRATION_ID, ProjectMemoryBudget } from "./project-memory-budget.js";
import { createEmptyPluginRegistry } from "./registry.js";
import type { PluginHookRegistration } from "./types.js";
type PromptHook = Pick<
  PluginHookRegistration<"before_prompt_build">,
  "handler" | "registrationId" | "requiresToolAuthority" | "priority" | "timeoutMs"
> & { pluginId?: string };
const phaseEvent = { prompt: "test", messages: [] };
function promptRunner(hooks: PromptHook[], options?: Parameters<typeof createHookRunner>[1]) {
  const registry = createEmptyPluginRegistry();
  registry.typedHooks.push(
    ...hooks.map((hook) => ({
      pluginId: "test",
      hookName: "before_prompt_build" as const,
      source: "test",
      ...hook,
    })),
  );
  return createHookRunner(registry, options);
}
const authority = {
  toolAuthorityFingerprint: "turn-authority",
  activeToolNames: ["message"],
  assertHostActive: () => undefined,
};

it("shares the remaining project recall budget across both Knowledge prompt phases", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const error = vi.fn();
  const lateContext = createDeferred();
  const skipped = vi.fn();
  const runner = promptRunner(
    [
      {
        pluginId: "knowledge",
        registrationId: KNOWLEDGE_INDEX_REGISTRATION_ID,
        handler: async (_event, ctx) => {
          if (!ctx.hookInvocation?.cacheOnly) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 400);
            });
          }
          return { appendSystemContext: "Pinned index" };
        },
      },
      {
        pluginId: "knowledge",
        requiresToolAuthority: true,
        handler: async () => {
          await lateContext.promise;
          return { appendContext: "Late evidence" };
        },
      },
      { pluginId: "knowledge", requiresToolAuthority: true, handler: skipped },
      {
        requiresToolAuthority: true,
        handler: () => ({ appendContext: "Other context" }),
      },
    ],
    { logger: { error, warn: vi.fn() } },
  );
  try {
    const budget = new ProjectMemoryBudget();
    const recall = budget.run(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 300);
        }),
    );
    await vi.advanceTimersByTimeAsync(300);
    await recall;
    const index = runner.runBeforePromptBuild(phaseEvent, {}, budget);
    await vi.advanceTimersByTimeAsync(400);
    await expect(index).resolves.toMatchObject({ appendSystemContext: "Pinned index" });

    await vi.advanceTimersByTimeAsync(500);
    const authorized = runner.runAuthorizedPromptBuild(
      phaseEvent,
      {},
      {
        ...authority,
        projectMemoryBudget: budget,
      },
    );
    await vi.advanceTimersByTimeAsync(300);
    await expect(authorized).resolves.toEqual({ appendContext: "Other context" });
    expect(error).toHaveBeenCalledWith(
      "[hooks] before_prompt_build handler from knowledge failed: timed out after 300ms",
    );
    expect(skipped).not.toHaveBeenCalled();
    await expect(runner.runBeforePromptBuild(phaseEvent, {}, budget)).resolves.toMatchObject({
      appendSystemContext: "Pinned index",
    });
  } finally {
    lateContext.resolve();
    vi.useRealTimers();
  }
});
