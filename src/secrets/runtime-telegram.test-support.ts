import { vi } from "vitest";
import { createRuntimeChannelSecretRegistry } from "./runtime-channel-secret.test-support.js";

const telegramRegistry = createRuntimeChannelSecretRegistry("telegram", "Telegram");

// mock-isolation: Use the real channel secret contract without loading plugin bootstrap state.
vi.mock("../channels/plugins/bootstrap-registry.js", () => ({
  getBootstrapChannelPlugin: (id: string) => telegramRegistry.getBootstrapChannelPlugin(id),
  getBootstrapChannelSecrets: (id: string) => telegramRegistry.getBootstrapChannelSecrets(id),
}));
