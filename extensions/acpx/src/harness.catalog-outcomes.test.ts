import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import { createAcpAgentHarness } from "./harness.js";

const inspectCatalog = vi.hoisted(() =>
  vi.fn<typeof import("./harness-catalog.js").inspectNativeModelCatalog>(),
);

vi.mock("./harness-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-catalog.js")>()),
  inspectNativeModelCatalog: inspectCatalog,
}));

function catalogHarness() {
  return createAcpAgentHarness({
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
}

const input = {
  config: {},
  agentId: "main",
  agentDir: "/tmp/agent",
  workspaceDir: "/tmp/workspace",
  configuredModelRefs: [],
};

it("reports a Vibe sign-in failure only for the Vibe runtime", async () => {
  inspectCatalog.mockRejectedValueOnce(
    Object.assign(new Error("Authentication required"), {
      name: "RequestError",
      code: -32000,
    }),
  );
  await expect(catalogHarness().loadModelCatalog?.(input)).resolves.toEqual({
    entries: [],
    outcomes: [{ provider: "acp-vibe", status: "auth-rejected", rejectionScope: "catalog" }],
  });
});

it("projects configured Mistral aliases on each Vibe snapshot and withdrawal", async () => {
  const row = {
    provider: "acp-vibe",
    id: "mistral-medium-3-5",
    name: "Medium",
    nativeRuntime: "acp-vibe",
  };
  const onSnapshot = vi.fn(async () => {});
  const controller = new AbortController();
  inspectCatalog.mockImplementationOnce(async (_agent, options, _normalize, publish) => {
    expect(options.signal.aborted).toBe(false);
    await publish!([row]);
    await publish!([]);
    controller.abort();
    expect(options.signal.aborted).toBe(true);
    throw controller.signal.reason;
  });
  await expect(
    catalogHarness().loadModelCatalog?.({
      ...input,
      signal: controller.signal,
      configuredModelRefs: [{ provider: "mistral", model: "mistral-medium-3.5" }],
      onSnapshot,
    }),
  ).rejects.toThrow();
  expect(onSnapshot.mock.calls).toEqual([
    [
      {
        entries: [row, { ...row, provider: "mistral", id: "mistral-medium-3.5" }],
        outcomes: [
          { provider: "acp-vibe", status: "ready" },
          { provider: "mistral", status: "ready" },
        ],
      },
    ],
    [
      {
        entries: [],
        outcomes: [
          { provider: "acp-vibe", status: "ready" },
          { provider: "mistral", status: "ready" },
        ],
      },
    ],
  ]);
});
