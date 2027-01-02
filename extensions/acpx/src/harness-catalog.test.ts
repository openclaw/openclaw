import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { expect, it, vi } from "vitest";
import { inspectNativeModelCatalog } from "./harness-catalog.js";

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
  createAcpRuntime: () => ({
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
  }),
}));

it("reads each model's advertised thinking levels for any ACP agent", async () => {
  const entries = await inspectNativeModelCatalog(
    "opencode",
    { agentCommand: ["opencode", "acp"], cwd: "/workspace", signal: new AbortController().signal },
    createPluginRuntimeMock().agent.normalizeThinkingLevel,
  );
  expect(entries?.map(({ id, reasoning, compat }) => ({ id, reasoning, compat }))).toEqual([
    { id: "big", reasoning: false, compat: undefined },
    {
      id: "haiku",
      reasoning: true,
      compat: { thinkingLevels: ["high", "max"], defaultThinkingLevel: "high" },
    },
  ]);
});
