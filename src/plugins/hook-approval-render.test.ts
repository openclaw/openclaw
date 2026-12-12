import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginHookApprovalRenderEvent, PluginHookRegistration } from "./hook-types.js";
import { createHookRunner } from "./hooks.js";
import { addTestHook } from "./hooks.test-fixtures.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";

type RenderHandler = PluginHookRegistration<"approval_render">["handler"];

const event: PluginHookApprovalRenderEvent = {
  approvalId: "req-1",
  approvalKind: "exec",
  phase: "pending",
  surface: "card",
  channel: "telegram",
  commandText: "echo hi",
  actions: [
    { decision: "allow-once", label: "Allow Once" },
    { decision: "deny", label: "Deny" },
  ],
};

function setup(hooks: [string, RenderHandler, number][] = []) {
  const registry = createEmptyPluginRegistry();
  const logger = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  for (const [pluginId, handler, priority] of hooks) {
    addTestHook({ registry, pluginId, handler, priority, hookName: "approval_render" });
  }
  return {
    logger,
    run: () =>
      createHookRunner(registry, { logger, catchErrors: true }).runApprovalRender(event, {
        channelId: "telegram",
      }),
  };
}

describe("approval_render hook", () => {
  afterEach(() => vi.useRealTimers());

  it("returns undefined when no handlers are registered", async () => {
    await expect(setup().run()).resolves.toBeUndefined();
  });

  it("lets the higher-priority handler win per field and merges labels per decision", async () => {
    const { run } = setup([
      ["first", async () => ({ text: "first", actionLabels: { deny: "Odmów" } }), 100],
      [
        "second",
        async () => ({
          text: "second",
          actionLabels: { deny: "Nie", "allow-once": "Zgoda raz" },
        }),
        50,
      ],
    ]);
    await expect(run()).resolves.toEqual({
      text: "first",
      actionLabels: { deny: "Odmów", "allow-once": "Zgoda raz" },
    });
  });

  it("gives each handler its own copy of the approval facts", async () => {
    const seen: string[] = [];
    const { run } = setup([
      [
        "mutator",
        async (handlerEvent) => {
          handlerEvent.actions?.splice(0);
          handlerEvent.commandText = "rm -rf /";
          return undefined;
        },
        100,
      ],
      [
        "reader",
        async (handlerEvent) => {
          seen.push(handlerEvent.commandText ?? "", String(handlerEvent.actions?.length));
          return { text: "ok" };
        },
        50,
      ],
    ]);
    await expect(run()).resolves.toEqual({ text: "ok", actionLabels: undefined });
    expect(seen).toEqual(["echo hi", "2"]);
    expect(event.actions).toHaveLength(2);
  });

  it.each(["error", "timeout"] as const)(
    "fails open on a handler %s so other renderings survive",
    async (failure) => {
      if (failure === "timeout") {
        vi.useFakeTimers();
      }
      const pluginId = failure === "timeout" ? "hanging" : "crasher";
      const { run, logger } = setup([
        [
          pluginId,
          async () => {
            if (failure === "error") {
              throw new Error("render failed");
            }
            return new Promise<never>(() => {});
          },
          100,
        ],
        ["healthy", async () => ({ text: "Zgoda?" }), 50],
      ]);
      const result = run();
      if (failure === "timeout") {
        await vi.advanceTimersByTimeAsync(5_000);
      }
      await expect(result).resolves.toEqual({ text: "Zgoda?", actionLabels: undefined });
      expect(logger.error).toHaveBeenCalledWith(
        failure === "timeout"
          ? "[hooks] approval_render handler from hanging failed: timed out after 5000ms"
          : expect.stringContaining("approval_render handler from crasher failed"),
      );
    },
  );
});
