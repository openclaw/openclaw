import { afterEach, describe, expect, it } from "vitest";
import {
  listCliRuntimeModelBackendBindings,
  resolveCliBackendConfig,
  resolveCliRuntimeCanonicalProvider,
} from "../agents/cli-backends.js";
import { isCliProvider } from "../agents/model-selection-cli.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { createRuntimeTestRegistry } from "./registry-runtime.test-helpers.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "./runtime.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";
import { createPluginRuntime } from "./runtime/index.js";
import { createPluginRecord } from "./status.test-helpers.js";

describe("runtime CLI backend consumers", () => {
  const owners: NonNullable<ReturnType<typeof getPluginInstance>>[] = [];

  afterEach(async () => {
    for (const owner of owners) {
      await owner.dispose();
    }
    owners.length = 0;
    resetPluginRuntimeStateForTest();
  });

  function registerBackend(provider: string) {
    const builder = createRuntimeTestRegistry(createPluginRuntime());
    const record = createPluginRecord({ id: provider });
    const api = builder.createApi(record, { config: {} });
    api.registerCliBackend({
      id: "fixture-cli",
      modelProvider: provider,
      config: { command: `${provider}-cli` },
      resolveModelId: ({ modelId }) => `${provider}:${modelId}`,
      subscriptionAuthDispatch: true,
    });
    const owner = getPluginInstance(record);
    if (!owner) {
      throw new Error("Expected the registered CLI backend to have an instance");
    }
    owners.push(owner);
    return { builder, owner };
  }

  it("defers runtime loading until selection and retires loaded callbacks with the owner", async () => {
    const builder = createRuntimeTestRegistry(createPluginRuntime());
    const record = createPluginRecord({ id: "lazy-provider" });
    const api = builder.createApi(record, { config: {} });
    const identity = { id: "lazy-cli", modelProvider: "lazy-provider" };
    let loads = 0;
    api.registerCliBackend({
      ...identity,
      config: { command: "" },
      loadRuntime: () => {
        loads++;
        return {
          ...identity,
          config: { command: "selected-cli" },
          resolveModelId: ({ modelId }) => modelId,
        };
      },
    });
    const owner = getPluginInstance(record);
    if (!owner) {
      throw new Error("Missing lazy backend owner");
    }
    owners.push(owner);
    setActivePluginRegistry(builder.registry);
    expect(resolveCliRuntimeCanonicalProvider({ runtime: "lazy-cli" })).toBe("lazy-provider");
    expect(loads).toBe(0);
    const selected = resolveCliBackendConfig("lazy-cli");
    expect(selected?.config.command).toBe("selected-cli");
    expect(selected?.pluginId).toBe("lazy-provider");
    expect(loads).toBe(1);
    expect(selected?.resolveModelId?.({ modelId: "demo" })).toBe("demo");
    await owner.dispose();
    expect(() => selected?.resolveModelId?.({ modelId: "demo" })).toThrow(
      /reloaded|disabled|retir/i,
    );
  });

  it("refreshes display metadata while retained execution hooks stay with their owner", async () => {
    const first = registerBackend("first-provider");
    setActivePluginRegistry(first.builder.registry);

    expect(isCliProvider(" FIXTURE-CLI ")).toBe(true);
    expect(resolveCliRuntimeCanonicalProvider({ runtime: "fixture-cli" })).toBe("first-provider");
    expect(listCliRuntimeModelBackendBindings()).toEqual([
      { provider: "first-provider", runtime: "fixture-cli" },
    ]);
    const retained = resolveCliBackendConfig("fixture-cli");
    expect(retained?.config.command).toBe("first-provider-cli");
    expect(retained?.resolveModelId?.({ modelId: "demo" })).toBe("first-provider:demo");

    const second = registerBackend("second-provider");
    setActivePluginRegistry(second.builder.registry);
    await first.owner.dispose();

    expect(resolveCliRuntimeCanonicalProvider({ runtime: "fixture-cli" })).toBe("second-provider");
    expect(listCliRuntimeModelBackendBindings()).toEqual([
      { provider: "second-provider", runtime: "fixture-cli" },
    ]);
    expect(resolveCliBackendConfig("fixture-cli")?.config.command).toBe("second-provider-cli");
    expect(() => retained?.resolveModelId?.({ modelId: "demo" })).toThrow(
      /reloaded|disabled|retir/i,
    );
  });

  it("keeps request-scoped CLI ownership ahead of the ambient registry", async () => {
    const ambient = registerBackend("ambient-provider");
    const scoped = registerBackend("scoped-provider");
    setActivePluginRegistry(ambient.builder.registry);
    await withPluginRuntimeRegistryScope(scoped.builder.registry, async () => {
      await Promise.resolve();
      expect(resolveCliRuntimeCanonicalProvider({ runtime: "fixture-cli" })).toBe(
        "scoped-provider",
      );
      expect(resolveCliBackendConfig("fixture-cli")?.config.command).toBe("scoped-provider-cli");
    });
    expect(resolveCliRuntimeCanonicalProvider({ runtime: "fixture-cli" })).toBe("ambient-provider");
  });
});
