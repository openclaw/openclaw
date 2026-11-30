import { expect, it } from "vitest";
import { classifyFoundryModel, selectLocalModels } from "./models.js";

// Shape observed from foundry-local-sdk 2.5.0 getCachedModels() on Windows Arm64.
const local = {
  id: "qwen2.5-0.5b-instruct-generic-cpu:4",
  alias: "qwen2.5-0.5b",
  providerType: "FoundryLocal",
  uri: "azureml://registries/azureml/models/qwen2.5-0.5b-instruct-generic-cpu/versions/4",
  isTestModel: false,
  task: "chat-completion",
  runtime: { deviceType: "CPU", executionProvider: "CPUExecutionProvider" },
  contextLength: 32_768,
  maxOutputTokens: 4_096,
  fileSizeMb: 822,
};

it.each([
  ["registered external provider", { providerType: "AzureFoundry" }, "provider type AzureFoundry"],
  [
    "external source in a local provider entry",
    { uri: "https://example.invalid/models/x" },
    "model source is not the Foundry Local registry",
  ],
  ["missing provider type", { providerType: undefined }, "provider type undefined"],
  ["test model", { isTestModel: true }, "test model"],
  ["non-chat task", { task: "automatic-speech-recognition" }, "task automatic-speech-recognition"],
  ["missing runtime", { runtime: undefined }, "runtime device missing"],
  ["unknown device", { runtime: { deviceType: "WebGPU" } }, "runtime device missing"],
  ["missing context length", { contextLength: undefined }, "token limits missing"],
  ["non-integer output limit", { maxOutputTokens: 1.5 }, "token limits missing"],
  ["unversioned id", { id: "qwen2.5-0.5b" }, "invalid model id"],
])("does not offer %s as an on-device model", (_name, patch, reason) => {
  expect(classifyFoundryModel({ ...local, ...patch })).toEqual({ local: false, reason });
});

it("rejects missing metadata", () => {
  expect(classifyFoundryModel(undefined)).toEqual({ local: false, reason: "metadata missing" });
});

it("keeps only deduplicated local chat entries from a mixed catalog", () => {
  const gpu = {
    ...local,
    id: "phi-4-mini-instruct-generic-gpu:1",
    alias: "",
    runtime: { deviceType: "GPU" },
    fileSizeMb: undefined,
  };
  expect(
    selectLocalModels([
      local,
      { ...local, providerType: "AzureFoundry", id: "gpt-x:1" },
      gpu,
      local,
      null,
    ]),
  ).toEqual([
    {
      id: "phi-4-mini-instruct-generic-gpu:1",
      alias: "phi-4-mini-instruct-generic-gpu:1",
      deviceType: "GPU",
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
    },
    {
      id: local.id,
      alias: "qwen2.5-0.5b",
      deviceType: "CPU",
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
      fileSizeMb: 822,
    },
  ]);
});
