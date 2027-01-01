import { afterEach, expect, it, vi } from "vitest";
import type { AgentModelConfig } from "../config/types.agents-shared.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata.test-support.js";
import { resolveInstalledPluginIndexPolicyHash } from "../plugins/installed-plugin-index-policy.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createUtilityCheckpointWriter } from "./utility-checkpoint.js";
import * as utilityCompletion from "./utility-completion.js";

const model = (id: string) => ({
  id,
  name: id,
  reasoning: false,
  input: ["text" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 400_000,
  maxTokens: 32_000,
});

afterEach(() => {
  setCurrentPluginMetadataSnapshot(undefined);
  vi.restoreAllMocks();
});

async function writerFor(utilityModel?: AgentModelConfig) {
  const provider = {
    api: "openai-completions" as const,
    baseUrl: "http://127.0.0.1:9",
    models: [model("large"), model("small"), model("cli")],
  };
  const config: OpenClawConfig = {
    agents: {
      defaults: {
        model: "fixture/large@personal",
        models: { "fixture/cli": { agentRuntime: { id: "claude-cli" } } },
        ...(utilityModel === undefined ? {} : { utilityModel }),
      },
    },
    models: { providers: { fixture: provider, elsewhere: provider } },
  };
  setCurrentPluginMetadataSnapshot(
    createPluginMetadataSnapshotFixture(
      {
        plugins: [
          {
            id: "fixture",
            modelCatalog: {
              providers: { fixture: { defaultUtilityModel: "small", models: [{ id: "small" }] } },
            },
          },
        ],
      },
      resolveInstalledPluginIndexPolicyHash(config),
    ),
    { config },
  );
  return await createUtilityCheckpointWriter({
    config,
    agentId: "main",
    route: { provider: "fixture", model: "large", authProfileId: "work" },
    timeoutMs: 1_000,
  });
}

it.each<[string, AgentModelConfig | undefined]>([
  ["automatic utility model", undefined],
  ["configured utility model", "fixture/small"],
  [
    "fallback when the utility model is on another provider",
    { primary: "elsewhere/small", fallbacks: ["fixture/large", "fixture/small"] },
  ],
  [
    "fallback when the utility model has its own runtime",
    { primary: "fixture/cli", fallbacks: ["fixture/small"] },
  ],
])("sends the history with the chat's provider and account: %s", async (_name, utilityModel) => {
  const run = vi
    .spyOn(utilityCompletion, "runUtilityCompletion")
    .mockRejectedValue(new Error("stop before the provider"));
  const writer = await writerFor(utilityModel);
  const request = writer!.createRequest(async () => "User: the codeword is copper");
  await expect(request("Summarize.", new AbortController().signal)).rejects.toThrow(
    "stop before the provider",
  );
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: "fixture",
      model: "small",
      authProfileId: "work",
      agentHarnessRuntimeOverride: "openclaw",
    }),
  );
});

it.each<[string, AgentModelConfig]>([
  ["on another provider", "elsewhere/small"],
  ["on another account", "fixture/small@shared"],
  ["turned off", { primary: "", fallbacks: ["fixture/small"] }],
])("writes no summary when the utility model is %s", async (_name, utilityModel) => {
  expect(await writerFor(utilityModel)).toBeUndefined();
});
