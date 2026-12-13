import { vi } from "vitest";
import { createRuntimeChannelSecretRegistry } from "./runtime-channel-secret.test-support.js";

const nextcloudTalkRegistry = createRuntimeChannelSecretRegistry(
  "nextcloud-talk",
  "Nextcloud Talk",
);

// mock-isolation: Use the real channel secret contract without loading plugin bootstrap state.
vi.mock("../channels/plugins/bootstrap-registry.js", () => ({
  getBootstrapChannelPlugin: (id: string) => nextcloudTalkRegistry.getBootstrapChannelPlugin(id),
  getBootstrapChannelSecrets: (id: string) => nextcloudTalkRegistry.getBootstrapChannelSecrets(id),
}));
