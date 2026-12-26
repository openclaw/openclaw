import path from "node:path";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import { createAcpAgentHarness } from "./harness.js";

vi.mock("./harness-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-catalog.js")>()),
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
    shutdown: () => {},
    api: createTestPluginApi({
      id: "acpx",
      pluginConfig: { agents: { vibe: { command: process.execPath } } },
      runtime: createPluginRuntimeMock(),
    }),
    getRuntime: async () => {
      throw new Error("catalog inspection must not start a runtime");
    },
  });

  await expect(
    harness.loadModelCatalog?.({
      config: {},
      agentId: "main",
      agentDir: "/tmp/agent",
      workspaceDir: "/tmp/workspace",
      configuredModelRefs: [],
    }),
  ).resolves.toEqual({
    entries: [],
    outcomes: [{ provider: "acp-vibe", status: "auth-rejected", rejectionScope: "catalog" }],
  });
});

it.each([
  ["disabled", false, process.execPath, false],
  ["not installed", true, path.join(process.execPath, "missing-executable"), false],
  ["enabled and installed", true, process.execPath, true],
] as const)(
  "checks catalog availability when %s without running the CLI",
  (_, enabled, command, expected) => {
    const harness = createAcpAgentHarness({
      agent: "vibe",
      label: "Mistral Vibe",
      isEnabled: () => enabled,
      shutdown: () => {},
      api: createTestPluginApi({
        id: "acpx",
        pluginConfig: { agents: { vibe: { command } } },
        runtime: createPluginRuntimeMock(),
      }),
      getRuntime: async () => {
        throw new Error("availability checks must not start a runtime");
      },
    });
    expect(harness.isModelCatalogRuntimeAvailable?.()).toBe(expected);
  },
);
