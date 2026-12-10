import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it } from "vitest";
import { createRuntimePluginWork } from "../agents/runtime-plugin-work.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { createOwnedInstance } from "./plugin-instance.test-support.js";
import { PluginInvocationScope } from "./plugin-invocation-scope.js";
import type { PluginToolRegistration } from "./registry-types.js";
import { bindPluginToolCallbacks } from "./tool-factory-runtime.js";

function createToolFixture(id: string) {
  const { instance, record, registry } = createOwnedInstance(id);
  const raw: AnyAgentTool = {
    name: "probe",
    description: "probe",
    parameters: { type: "object", properties: {} },
    execute: async () => ({
      content: [{ type: "text", text: instance.wrap(() => "served")() }],
    }),
  };
  const entry: PluginToolRegistration = {
    pluginId: record.id,
    source: record.source,
    names: ["probe"],
    optional: false,
    factory: () => raw,
  };
  const tool = bindPluginToolCallbacks(entry, registry, raw);
  const work = createRuntimePluginWork("prepared-generation-lease");
  const scope = new PluginInvocationScope(registry, [instance], { work });
  return {
    instance,
    scope,
    tool,
    turn: scope.run(() => AsyncLocalStorage.snapshot()),
    async release() {
      scope.release();
      work.release();
      await instance.dispose();
    },
  };
}

it("keeps a turn's resolved tool callable while the plugin drains", async () => {
  const fixture = createToolFixture("tool-drain");
  try {
    await expect(fixture.turn(() => fixture.tool.execute("call-1", {}))).resolves.toMatchObject({
      content: [{ type: "text", text: "served" }],
    });
    expect(fixture.instance.retainedWorkCount).toBe(1);

    // A reload observes that admitted work with ordinary admission closed.
    fixture.instance.quiesce();

    // The turn already holds this plugin, so its resolved tool id keeps serving
    // instead of failing with PluginInstanceUnavailableError.
    await expect(fixture.turn(() => fixture.tool.execute("call-2", {}))).resolves.toMatchObject({
      content: [{ type: "text", text: "served" }],
    });
  } finally {
    await fixture.release();
  }
});

it("still refuses a tool call that would start fresh work during a drain", async () => {
  const fixture = createToolFixture("tool-drain-fresh");
  try {
    fixture.instance.quiesce();
    await expect(fixture.turn(() => fixture.tool.execute("call-1", {}))).rejects.toThrow(
      "was reloaded or disabled",
    );
    expect(fixture.instance.ordinaryCallCount).toBe(0);
  } finally {
    await fixture.release();
  }
});
