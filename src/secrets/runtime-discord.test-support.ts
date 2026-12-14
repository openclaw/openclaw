import { vi } from "vitest";
import { createRuntimeChannelSecretRegistry } from "./runtime-channel-secret.test-support.js";

const discordRegistry = createRuntimeChannelSecretRegistry("discord", "Discord");

// mock-isolation: Use the real channel secret contract without loading plugin bootstrap state.
vi.mock("../channels/plugins/bootstrap-registry.js", () => ({
  getBootstrapChannelPlugin: (id: string) => discordRegistry.getBootstrapChannelPlugin(id),
  getBootstrapChannelSecrets: (id: string) => discordRegistry.getBootstrapChannelSecrets(id),
}));
