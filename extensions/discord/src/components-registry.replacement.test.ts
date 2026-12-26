import {
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/channel-test-helpers";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { loadPluginInstanceForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, expect, it } from "vitest";
import { discordComponentRegistryState } from "./components-registry-state.js";
import {
  registerDiscordComponentEntries,
  resolveDiscordComponentEntryWithPersistence,
} from "./components-registry.js";
import { clearDiscordComponentEntriesForTest } from "./components-registry.test-support.js";

afterEach(() => {
  clearDiscordComponentEntriesForTest();
  resetPluginRuntimeStateForTest();
  resetPluginStateStoreForTests();
});

it("keeps saving components after the Discord plugin is replaced", async () => {
  const state = await createOpenClawTestState({ layout: "state-only", prefix: "discord-replace-" });
  const load = async () => {
    const instance = await loadPluginInstanceForTest({
      pluginId: "discord",
      config: { plugins: { allow: ["discord"], entries: { discord: { enabled: true } } } },
    });
    setActivePluginRegistry(instance.registry);
    return instance;
  };
  const register = (id: string) =>
    registerDiscordComponentEntries({ entries: [{ id, kind: "button", label: id }], modals: [] });
  const previous = await load();
  let successor: typeof previous | undefined;
  try {
    await previous.run(() => register("before"));
    successor = await load();
    await successor.run(() => register("after"));
    discordComponentRegistryState.componentEntries.clear();
    await expect(
      successor.run(() =>
        resolveDiscordComponentEntryWithPersistence({ id: "after", consume: false }),
      ),
    ).resolves.toMatchObject({ id: "after" });
  } finally {
    await successor?.dispose();
    await previous.dispose();
    await state.cleanup();
  }
});
