import { createAcpRuntime } from "acpx/runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { expect, it, vi } from "vitest";
import { inspectNativeModelCatalog } from "./harness-catalog.js";
import { createAcpAgentHarness } from "./harness.js";

const efforts: Record<string, string[] | undefined> = {
  big: undefined,
  haiku: ["high", "max", "default"],
};

const configOptions = (model: string) => [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: model,
    options: Object.keys(efforts).map((value) => ({ value })),
  },
  ...(efforts[model]
    ? [
        {
          id: "effort",
          category: "thought_level",
          type: "select",
          currentValue: efforts[model][0],
          options: efforts[model].map((value) => ({ value })),
        },
      ]
    : []),
];

vi.mock("acpx/runtime", () => ({
  createAcpRuntime: vi.fn(() => ({
    ensureSession: async () => ({}),
    getStatus: async () => ({
      models: {
        currentModelId: "big",
        availableModels: Object.keys(efforts).map((modelId) => ({ modelId, name: modelId })),
      },
      details: { configOptions: configOptions("big") },
    }),
    setConfigOption: async ({ value }: { value: string }) => ({
      configOptions: configOptions(value),
    }),
    shutdown: async () => {},
  })),
}));

it.each([
  { mapMs: undefined, savedSeconds: undefined, expectedMs: 120_000 },
  { mapMs: 2_500, savedSeconds: undefined, expectedMs: 2_500 },
  { mapMs: 185_000, savedSeconds: undefined, expectedMs: 185_000 },
  { mapMs: 2_500, savedSeconds: 7, expectedMs: 7_000 },
])(
  "inspects the catalog with a $expectedMs ms runtime budget",
  async ({ mapMs, savedSeconds, expectedMs }) => {
    const harness = createAcpAgentHarness({
      agent: "opencode",
      label: "OpenCode",
      isEnabled: () => true,
      shutdown: () => {},
      api: createTestPluginApi({
        id: "acpx",
        pluginConfig: {
          agents: { opencode: { command: process.execPath } },
          timeoutSeconds: savedSeconds,
        },
        runtime: createPluginRuntimeMock(),
      }),
      getRuntime: async () => {
        throw new Error("catalog inspection must use a one-shot runtime");
      },
    });
    const catalog = await harness.loadModelCatalog?.({
      config: mapMs === undefined ? {} : { timeouts: { "plugin.acpx.runtime-operation": mapMs } },
      agentId: "main",
      agentDir: "/agent",
      workspaceDir: "/workspace",
      configuredModelRefs: [],
    });
    expect(catalog).toMatchObject({ outcomes: [{ provider: "acp-opencode", status: "ready" }] });
    expect(createAcpRuntime).toHaveBeenLastCalledWith(
      expect.objectContaining({ timeoutMs: expectedMs }),
    );
  },
);

it("reads each model's advertised thinking levels for any ACP agent", async () => {
  const entries = await inspectNativeModelCatalog(
    "opencode",
    { agentCommand: ["opencode", "acp"], cwd: "/workspace", signal: new AbortController().signal },
    createPluginRuntimeMock().agent.normalizeThinkingLevel,
  );
  expect(entries.map(({ id, reasoning, compat }) => ({ id, reasoning, compat }))).toEqual([
    { id: "big", reasoning: false, compat: undefined },
    {
      id: "haiku",
      reasoning: true,
      compat: { thinkingLevels: ["high", "max"], defaultThinkingLevel: "high" },
    },
  ]);
});
