import { expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "../runtime-api.js";
import { createAcpAgentHarness } from "./harness.js";

vi.mock("./native-agents.js", () => ({
  createAcpxAgentRegistry: () => ({
    inspect: () => ({ launch: { kind: "installed", argv: ["vibe-acp"] } }),
  }),
}));

vi.mock("./harness-catalog.js", () => ({
  inspectNativeModelCatalog: async () => {
    throw Object.assign(new Error("Authentication required"), {
      name: "RequestError",
      code: -32000,
    });
  },
}));

it("reports a Vibe sign-in failure only for the Vibe runtime", async () => {
  const harness = createAcpAgentHarness({
    agent: "vibe",
    label: "Mistral Vibe",
    isEnabled: () => true,
    shutdown: () => undefined,
    api: { pluginConfig: {} } as unknown as OpenClawPluginApi,
    getRuntime: async () => {
      throw new Error("catalog inspection must not start a runtime");
    },
  });

  const catalog = await harness.loadModelCatalog?.({ configuredModelRefs: [] } as never);

  expect(catalog?.outcomes).toEqual([
    { provider: "acp-vibe", status: "auth-rejected", rejectionScope: "catalog" },
  ]);
});
