import { vi } from "vitest";
import { createRuntimeChannelSecretRegistry } from "./runtime-channel-secret.test-support.js";

const zaloRegistry = createRuntimeChannelSecretRegistry("zalo", "Zalo");

// mock-isolation: Use the real channel secret contract without loading plugin bootstrap state.
vi.mock("../channels/plugins/bootstrap-registry.js", () => ({
  getBootstrapChannelPlugin: (id: string) => zaloRegistry.getBootstrapChannelPlugin(id),
  getBootstrapChannelSecrets: (id: string) => zaloRegistry.getBootstrapChannelSecrets(id),
}));
