import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createHookRunner } from "./hooks.js";
import { createMockPluginRegistry } from "./hooks.test-helpers.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { createTestPluginRegistry } from "./registry-runtime.test-helpers.js";
import { createPluginRecord } from "./status.test-helpers.js";

describe("before_tool_search", () => {
  it("requires prompt modification and shares only eligible names without conversation access", async () => {
    const builder = createTestPluginRegistry();
    const seen = vi.fn();
    for (const allowed of [false, true]) {
      const record = createPluginRecord({ id: allowed ? "allowed" : "blocked", origin: "global" });
      builder.registry.plugins.push(record);
      const api = builder.createApi(record, {
        config: {},
        hookPolicy: { allowPromptModification: allowed, allowConversationAccess: false },
      });
      const instance = getPluginInstance(record)!;
      onTestFinished(async () => {
        await instance.dispose();
      });
      api.on("before_tool_search", ({ toolNames }) => {
        Reflect.set(toolNames, 1, "injected");
        return { defer: [...toolNames] };
      });
      api.on("before_tool_search", (event, ctx) => {
        seen(record.id, event, ctx.agentId);
      });
    }
    const runner = createHookRunner(builder.registry);
    const input = { toolNames: ["calendar"], prompt: "private", messages: [], tools: [] };
    const result = await runner.runBeforeToolSearch(input, { agentId: "main" });
    expect(seen).toHaveBeenCalledExactlyOnceWith("allowed", { toolNames: ["calendar"] }, "main");
    expect(input.toolNames).toEqual(["calendar"]);
    expect(result).toEqual({ defer: ["calendar"] });
  });

  it("unions only exact names and ignores malformed hints", async () => {
    const input = { toolNames: ["calendar", "mail", "files"] };
    const last = vi.fn(() => ({ defer: ["mail", "mail", "FILES", " files ", "*"] }));
    const runner = createHookRunner(
      createMockPluginRegistry([
        {
          hookName: "before_tool_search",
          handler: () => ({ defer: ["calendar", "unknown"], toolsAllow: ["*"] }),
        },
        { hookName: "before_tool_search", handler: () => ({ defer: "files" }) },
        { hookName: "before_tool_search", handler: () => ({ defer: [null, "files"] }) },
        { hookName: "before_tool_search", handler: last },
      ]),
    );
    expect(await runner.runBeforeToolSearch(input, {})).toEqual({ defer: ["calendar", "mail"] });
    expect(last).toHaveBeenCalledWith(input, {});
  });
});
