import { expect, it } from "vitest";
import { createRuntimePluginWork } from "../agents/runtime-plugin-work.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { createOwnedInstance } from "./plugin-instance.test-support.js";
import { PluginInvocationScope } from "./plugin-invocation-scope.js";
import { markPluginRegistryActive, markPluginRegistryRetired } from "./registry-lifecycle.js";
import type { PluginToolRegistration } from "./registry-types.js";
import { bindPluginToolCallbacks } from "./tool-factory-runtime.js";

function createToolFixture(id: string, options: { activated?: boolean } = {}) {
  const { instance, record, registry } = createOwnedInstance(id);
  if (options.activated) {
    markPluginRegistryActive(registry);
  }
  const raw: AnyAgentTool = {
    name: "probe",
    label: "Probe",
    description: "probe",
    parameters: { type: "object", properties: {} },
    execute: async () => ({
      content: [{ type: "text", text: instance.wrap(() => "served")() }],
      details: undefined,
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
    turn: <T>(run: () => T) => scope.run(run),
    async release() {
      scope.release();
      work.release();
      await instance.dispose();
      markPluginRegistryRetired(registry);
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

it("does not treat a refused invocation as prior tool admission", async () => {
  const fixture = createToolFixture("tool-drain-refused");
  try {
    fixture.instance.quiesce();
    await expect(fixture.turn(() => fixture.tool.execute("call-1", {}))).rejects.toThrow(
      "was reloaded or disabled",
    );
    await expect(fixture.turn(() => fixture.tool.execute("call-2", {}))).rejects.toThrow(
      "was reloaded or disabled",
    );
    expect(fixture.instance.ordinaryCallCount).toBe(0);
    expect(fixture.instance.retainedWorkCount).toBe(0);
  } finally {
    await fixture.release();
  }
});

it("scopes one tool's retained admission to its exact owning instance", async () => {
  const owner = createOwnedInstance("tool-drain-owner-first");
  const other = createOwnedInstance("tool-drain-owner-second");
  const work = createRuntimePluginWork("prepared-generation-lease");
  work.retain(owner.instance);
  work.retain(other.instance);
  const scope = new PluginInvocationScope(owner.registry, [owner.instance, other.instance], {
    work,
  });
  const raw: AnyAgentTool = {
    name: "probe",
    label: "Probe",
    description: "probe",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      // Another retained plugin is still fenced by its own admission owner.
      other.instance.quiesce();
      let outcome = "served";
      try {
        other.instance.run(() => undefined);
      } catch (error) {
        outcome = error instanceof Error ? error.message : String(error);
      }
      return { content: [{ type: "text", text: outcome }], details: undefined };
    },
  };
  const entry: PluginToolRegistration = {
    pluginId: owner.record.id,
    source: owner.record.source,
    names: ["probe"],
    optional: false,
    factory: () => raw,
  };
  const tool = bindPluginToolCallbacks(entry, owner.registry, raw);

  try {
    await expect(scope.run(() => tool.execute("call-1", {}))).resolves.toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("was reloaded or disabled") }],
    });
  } finally {
    scope.release();
    work.release();
    await owner.instance.dispose();
    await other.instance.dispose();
  }
});

it("keeps a held turn serving through the published-registry guard while draining", async () => {
  const fixture = createToolFixture("tool-drain-published", { activated: true });
  try {
    await expect(fixture.turn(() => fixture.tool.execute("call-1", {}))).resolves.toMatchObject({
      content: [{ type: "text", text: "served" }],
    });
    expect(fixture.instance.retainedWorkCount).toBe(1);
    fixture.instance.quiesce();
    await expect(fixture.turn(() => fixture.tool.execute("call-2", {}))).resolves.toMatchObject({
      content: [{ type: "text", text: "served" }],
    });
  } finally {
    await fixture.release();
  }
});

it("does not admit a fresh published tool just because its plugin has an active call", async () => {
  const fixture = createToolFixture("tool-drain-published-fresh", { activated: true });
  try {
    await fixture.instance.run(async () => {
      fixture.instance.quiesce();
      await expect(fixture.tool.execute("fresh", {})).rejects.toThrow("no longer active");
    });
    await expect(fixture.turn(() => fixture.tool.execute("call-1", {}))).rejects.toThrow(
      "no longer active",
    );
    expect(fixture.instance.ordinaryCallCount).toBe(0);
  } finally {
    await fixture.release();
  }
});
