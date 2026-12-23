import fs from "node:fs";
import path from "node:path";
import { calculateUsageCost } from "@openclaw/llm-core";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { DEFAULT_CONTEXT_TOKENS } from "../agents/defaults.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import { parseWorkerLaunchDescriptor } from "../worker/launch-descriptor.js";
import { assertNativeInferenceAssignment } from "../worker/native-inference-startup.js";
import { nodeWorkerLaunchSecrets } from "./node-worker-child-secrets.js";
import {
  projectNodeWorkerNativeInference as project,
  snapshotNodeWorkerNativeInference as capture,
} from "./node-worker-native-inference.js";
import {
  TEST_WORKER_ENDPOINT,
  testWorkerLaunchInput,
} from "./node-worker-supervisor.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const credential = "synthetic-native-key";
const providerHeader = "synthetic-provider-header";
const modelHeader = "synthetic-model-header";

function model(id: string, headers?: Record<string, string>) {
  return {
    id,
    name: id,
    contextWindow: 8192,
    maxTokens: 1024,
    reasoning: false,
    input: ["text"] as Array<"text">,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(headers ? { headers } : {}),
  };
}

function snapshot(overrides: Partial<ModelProviderConfig> = {}, platform?: NodeJS.Platform) {
  const provider: ModelProviderConfig = {
    apiKey: credential,
    api: "openai-completions",
    baseUrl: "https://model.example.test/v1",
    headers: { "x-provider": providerHeader },
    models: [model("model-1"), model("model-2", { "x-model": modelHeader })],
    ...overrides,
  };
  return capture({ models: { providers: { "provider-1": provider } } }, {}, platform);
}

function descriptor(modelId = "model-1", workspace = tempDirs.make("node-native-")) {
  const input = testWorkerLaunchInput(workspace, "native-turn");
  input.descriptor.assignment.inference = "runtime-local";
  input.descriptor.assignment.modelRef = { provider: "provider-1", model: modelId };
  return parseWorkerLaunchDescriptor({
    ...input.descriptor,
    connectionEndpoint: TEST_WORKER_ENDPOINT,
  });
}

it.each<[string, Partial<ModelProviderConfig>]>([
  ["default provider API", { api: undefined }],
  ["empty provider headers", { headers: {}, models: [model("model-1")] }],
])("supports %s", async (_name, overrides) => {
  const startup = project((await snapshot(overrides))!, descriptor());
  expect(startup.config.models[0]?.api).toBe("openai-completions");
});

it("can launch models without a declared context window alongside sized models", async () => {
  const captured = await snapshot({
    models: [
      { ...model("unknown"), contextWindow: undefined },
      { ...model("large"), contextWindow: undefined, contextTokens: 300_000 },
      model("small"),
    ],
  });
  const startup = project(captured!, descriptor("unknown"));
  expect(startup.config.models.map(({ id, contextWindow }) => [id, contextWindow])).toEqual([
    ["unknown", DEFAULT_CONTEXT_TOKENS],
    ["large", 300_000],
    ["small", 8192],
  ]);
});

it("passes unknown prices to the local runtime", async () => {
  const cost = { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 };
  const captured = await snapshot({
    models: [{ ...model("model-1"), cost: { ...cost, unpriced: ["cacheWrite"] } }, model("known")],
  });
  const [partial, known] = project(captured!, descriptor()).config.models;
  const usage = { input: 1_000_000, cacheWrite: 50 };
  expect(calculateUsageCost(usage, partial!.cost)).toMatchObject({
    total: 0.8,
    totalOrigin: "unpriced",
  });
  expect(calculateUsageCost(usage, known!.cost)).not.toHaveProperty("totalOrigin", "unpriced");
});

it("rejects a selected model that is absent from the node config", async () => {
  const captured = await snapshot();
  expect(() => project(captured!, descriptor("missing"))).toThrow(
    "Configure it under models.providers with a usable credential in the node openclaw.json",
  );
});

it("captures credentials and header bytes for child diagnostics", async () => {
  const assignment = descriptor();
  expect(new Set(nodeWorkerLaunchSecrets(assignment, await snapshot()))).toEqual(
    new Set([assignment.admission.credential, credential, providerHeader, modelHeader]),
  );
});

it.each<[Partial<ModelProviderConfig>, NodeJS.Platform?]>([
  [{ apiKey: undefined }],
  [{ models: [{ ...model("audio-model"), input: ["audio" as never] }] }],
  [{ api: "azure-openai-responses" }],
  [{ api: "google-vertex", apiKey: "gcp-vertex-credentials" }],
  [{}, "win32"],
])("does not advertise unsupported inference: %j, %s", async (overrides, platform) => {
  expect(await snapshot(overrides, platform)).toBeUndefined();
});

it("canonicalizes the exact assigned workspace instead of granting a parent tree", async () => {
  const root = tempDirs.make("node-native-workspace-");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const link = path.join(root, "workspace-link");
  fs.symlinkSync(workspace, link, "junction");
  const assignment = descriptor("model-1", link);
  const startup = project((await snapshot())!, assignment);
  expect(startup.config.workspace).toBe(fs.realpathSync(workspace));
  expect(() => assertNativeInferenceAssignment(startup, assignment)).not.toThrow();
});
