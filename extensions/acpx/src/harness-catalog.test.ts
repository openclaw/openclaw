import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { expect, it, vi } from "vitest";
import { inspectNativeModelCatalog } from "./harness-catalog.js";
import { resolveBundledThrongLaunch } from "./throng-verification.js";

const { getStatus } = vi.hoisted(() => ({ getStatus: vi.fn() }));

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
    getStatus,
    setConfigOption: async ({ value }: { value: string }) => ({
      configOptions: configOptions(value),
    }),
    shutdown: async () => {},
  }),
}));

it("reads each model's advertised thinking levels for any ACP agent", async () => {
  getStatus.mockResolvedValueOnce({
    models: {
      currentModelId: "big",
      availableModels: Object.keys(efforts).map((modelId) => ({ modelId, name: modelId })),
    },
    details: { configOptions: configOptions("big") },
  });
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

it("offers the configured model only for a bundled Throng session without a model menu", async () => {
  const command = resolveBundledThrongLaunch();
  if (!command) {
    return;
  }
  const inspect = (agentCommand: string[]) =>
    inspectNativeModelCatalog(
      "throng",
      { agentCommand, cwd: "/workspace", signal: new AbortController().signal },
      createPluginRuntimeMock().agent.normalizeThinkingLevel,
    );
  getStatus.mockResolvedValue({});
  expect(await inspect(command)).toEqual([
    {
      provider: "acp-throng",
      id: "configured",
      name: "Throng configured model",
      nativeRuntime: "acp-throng",
      input: ["text"],
      reasoning: false,
    },
  ]);
  expect(await inspect(["custom-throng", "acp"])).toEqual([]);
  expect(await inspect([...command, "--model", "custom"])).toEqual([]);
  getStatus.mockResolvedValueOnce({
    models: { currentModelId: "m", availableModels: [{ modelId: "m", name: "Model M" }] },
  });
  expect((await inspect(command)).map((entry) => entry.id)).toEqual(["m"]);
});
