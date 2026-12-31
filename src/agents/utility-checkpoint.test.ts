import { afterEach, expect, it, vi } from "vitest";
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

it.each([
  { name: "automatic", utilityModel: undefined, account: "work" },
  { name: "configured", utilityModel: "fixture/small", account: "work" },
  { name: "configured with an account", utilityModel: "fixture/small@shared", account: "shared" },
])("sends the history with the chat's account: $name utility model", async (testCase) => {
  const config: OpenClawConfig = {
    agents: {
      defaults: {
        model: "fixture/large@personal",
        ...(testCase.utilityModel ? { utilityModel: testCase.utilityModel } : {}),
      },
    },
    models: {
      providers: {
        fixture: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9",
          models: [model("large"), model("small")],
        },
      },
    },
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
  const run = vi
    .spyOn(utilityCompletion, "runUtilityCompletion")
    .mockRejectedValue(new Error("stop before the provider"));
  const writer = await createUtilityCheckpointWriter({
    config,
    agentId: "main",
    route: { provider: "fixture", model: "large", authProfileId: "work" },
    timeoutMs: 1_000,
  });
  const request = writer!.createRequest(async () => "User: the codeword is copper");
  await expect(request("Summarize.", new AbortController().signal)).rejects.toThrow(
    "stop before the provider",
  );
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: "fixture",
      model: "small",
      authProfileId: testCase.account,
    }),
  );
});
