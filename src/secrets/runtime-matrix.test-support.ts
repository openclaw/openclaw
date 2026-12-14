import { vi } from "vitest";
import { createRuntimeChannelSecretRegistry } from "./runtime-channel-secret.test-support.js";

const matrixRegistry = createRuntimeChannelSecretRegistry("matrix", "Matrix");

// mock-isolation: Use the real channel secret contract without loading plugin bootstrap state.
vi.mock("../channels/plugins/bootstrap-registry.js", () => ({
  getBootstrapChannelPlugin: (id: string) => matrixRegistry.getBootstrapChannelPlugin(id),
  getBootstrapChannelSecrets: (id: string) => matrixRegistry.getBootstrapChannelSecrets(id),
}));
