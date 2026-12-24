import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import type { PluginRegistry } from "../plugins/registry.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { resolveGatewayTestFileFixture } from "./server-file-fixtures.test-support.js";
import { createDefaultGatewayTestChannels } from "./test-helpers.channels.js";
import { createDefaultGatewayTestSpeechProviders } from "./test-helpers.speech.js";

function createStubPluginRegistry(): PluginRegistry {
  return {
    ...createEmptyPluginRegistry(),
    channels: createDefaultGatewayTestChannels(),
    speechProviders: createDefaultGatewayTestSpeechProviders(),
  };
}

const GATEWAY_TEST_PLUGIN_REGISTRY_STATE_KEY = Symbol.for(
  "openclaw.gatewayTestHelpers.pluginRegistryState",
);

const pluginRegistryState = resolveGatewayTestFileFixture(
  GATEWAY_TEST_PLUGIN_REGISTRY_STATE_KEY,
  () => ({ registry: createStubPluginRegistry() }),
);

setActivePluginRegistry(pluginRegistryState.registry);

function replaceTestPluginRegistry(registry: PluginRegistry): void {
  Object.assign(pluginRegistryState.registry, registry);
  setActivePluginRegistry(pluginRegistryState.registry);
}

export function setTestPluginRegistry(registry: PluginRegistry): void {
  replaceTestPluginRegistry(registry);
}

export function resetTestPluginRegistry(): void {
  replaceTestPluginRegistry(createStubPluginRegistry());
}

export function getTestPluginRegistry(): PluginRegistry {
  return pluginRegistryState.registry;
}

export function createClaudeCliRegistrationFixture(): PluginRegistry["cliBackends"][number] {
  return {
    pluginId: "anthropic",
    source: "test",
    backend: {
      id: "claude-cli",
      modelProvider: "anthropic",
      config: { command: "claude" },
      bundleMcp: false,
    },
  };
}
