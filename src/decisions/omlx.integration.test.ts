import path from "node:path";
import { expect, it } from "vitest";
import { resolveAgentDir } from "../agents/agent-scope.js";
import {
  activateDecisionRegistry,
  decisionOptions,
  resetDecisionTestRuntime,
  warmPreparedDecisionHttp,
} from "../agents/decision-inference.test-support.js";
import { acquireAgentRunPreparedModelRuntime } from "../agents/prepared-model-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listDecisionModels } from "../gateway/server-methods/models-list-capabilities.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareDecisionProviderReload } from "./provider-reload.js";
import { evaluateDecisionV2InRegistry } from "./runtime.js";
import type { DecisionBatchV2 } from "./types-v2.js";

type Recorded = {
  method?: string;
  path?: string;
  auth?: string;
  body?: Record<string, unknown>;
};

const batch: DecisionBatchV2 = {
  state: { type: "text", text: "Checkout is returning HTTP 500 for all users." },
  questions: {
    urgent: { type: "boolean", instructions: "Is this an urgent outage?" },
    route: {
      type: "choice",
      instructions: "Which team should handle this?",
      criteria: { ops: "Operations", sales: "Sales" },
    },
    severity: {
      type: "score",
      instructions: "Rate severity",
      criteria: ["Low", "Medium", "Critical"],
    },
  },
};

function omlxConfig(root: string, origin: string, apiKey?: string): OpenClawConfig {
  return {
    agents: {
      defaults: {
        workspace: path.join(root, "workspace"),
        decisionModel: "omlx/clef-flash-4bit",
      },
    },
    models: {
      providers: {
        omlx: {
          baseUrl: `${origin}/v1`,
          ...(apiKey ? { apiKey } : {}),
          models: [],
        },
      },
    },
    plugins: { allow: ["omlx"], slots: { memory: "none" } },
  };
}

it.each([
  ["a keyless local", undefined],
  ["a keyed", "synthetic-omlx-key"],
] as const)(
  "discovers oMLX VLMs and decision models and evaluates through %s /v1/decisions server",
  async (_label, apiKey) => {
    await withOpenClawTestState(
      {
        env: {
          OPENCLAW_BUNDLED_PLUGINS_DIR: path.resolve("extensions"),
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
          OMLX_API_KEY: undefined,
          HTTP_PROXY: undefined,
          HTTPS_PROXY: undefined,
          ALL_PROXY: undefined,
          http_proxy: undefined,
          https_proxy: undefined,
          all_proxy: undefined,
        },
      },
      async (state) => {
        const requests: Recorded[] = [];
        try {
          await withServer(
            (request, response) => {
              const chunks: Buffer[] = [];
              request.on("data", (chunk: Buffer) => chunks.push(chunk));
              request.on("end", () => {
                const raw = Buffer.concat(chunks).toString();
                const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
                requests.push({
                  method: request.method,
                  path: request.url,
                  auth: request.headers.authorization,
                  body,
                });
                response.setHeader("content-type", "application/json");
                if (request.method === "GET" && request.url === "/v1/models") {
                  response.end(
                    JSON.stringify({
                      object: "list",
                      data: [
                        {
                          id: "NemoChonk-Nano-95BA7B",
                          model_type: "vlm",
                          input_modalities: ["text", "image"],
                          max_model_len: 1_048_576,
                        },
                        {
                          id: "cohere2-moe-text-vlm",
                          model_type: "vlm",
                          max_model_len: 32_768,
                        },
                        { id: "Qwen3-4B-Instruct", model_type: "llm", max_model_len: 32_768 },
                        { id: "clef-flash-4bit", model_type: "decision", max_model_len: 262_144 },
                        { id: "bge-m3", model_type: "embedding", max_model_len: 8_192 },
                      ],
                    }),
                  );
                  return;
                }
                if (request.method === "POST" && request.url === "/v1/decisions") {
                  response.end(
                    JSON.stringify({
                      object: "decision",
                      model: "clef-flash-4bit",
                      answers: [
                        { type: "predicate", name: "urgent", probability: 0.99 },
                        {
                          type: "choice",
                          name: "route",
                          choice: "ops",
                          confidence: 0.96,
                          probabilities: [
                            { value: "ops", probability: 0.98 },
                            { value: "sales", probability: 0.02 },
                          ],
                        },
                        {
                          type: "score",
                          name: "severity",
                          score: 1.9,
                          confidence: 0.9,
                          probabilities: [
                            { value: 0, label: "0", probability: 0.02 },
                            { value: 1, label: "1", probability: 0.06 },
                            { value: 2, label: "2", probability: 0.92 },
                          ],
                        },
                      ],
                      usage: { input_tokens: 84, output_tokens: 0 },
                    }),
                  );
                  return;
                }
                response.writeHead(404).end();
              });
            },
            async (origin) => {
              const config = omlxConfig(state.root, origin, apiKey);
              const registry = await activateDecisionRegistry(config, {
                onlyPluginIds: ["omlx"],
                pluginSdkResolution: "src",
                preferBuiltPluginArtifacts: false,
                cache: false,
              });
              try {
                await using run = await acquireAgentRunPreparedModelRuntime(
                  {
                    config,
                    agentId: "main",
                    agentDir: resolveAgentDir(config, "main"),
                    workspaceDir: config.agents!.defaults!.workspace!,
                    loadRuntimePlugins: true,
                    runtimePluginSelections: [
                      { provider: "omlx", modelId: "clef-flash-4bit", agentId: "main" },
                    ],
                  },
                  { catalogMode: "static" },
                );
                const catalog = await run.snapshot.loadFullModelCatalog!({
                  refresh: true,
                  wait: true,
                });
                const entries = catalog!.entries;
                expect(
                  entries.find(
                    (entry) => entry.provider === "omlx" && entry.id === "NemoChonk-Nano-95BA7B",
                  )?.input,
                ).toEqual(["text", "image"]);
                expect(
                  entries.find(
                    (entry) => entry.provider === "omlx" && entry.id === "cohere2-moe-text-vlm",
                  )?.input,
                ).toEqual(["text"]);
                expect(
                  entries.find(
                    (entry) => entry.provider === "omlx" && entry.id === "Qwen3-4B-Instruct",
                  )?.input,
                ).toEqual(["text"]);
                expect(
                  entries.find(
                    (entry) => entry.provider === "omlx" && entry.id === "clef-flash-4bit",
                  )?.input,
                ).toEqual(["text"]);
                expect(
                  listDecisionModels({
                    config,
                    snapshot: run.snapshot.metadataSnapshot,
                    catalog: entries,
                  }),
                ).toEqual([
                  expect.objectContaining({
                    provider: "omlx",
                    id: "clef-flash-4bit",
                    pluginId: "omlx",
                    capabilities: expect.objectContaining({
                      questionTypes: ["boolean", "choice", "score"],
                      maxQuestions: 200,
                      maxChoiceAlternatives: 255,
                      maxScoreLevels: 10,
                      confidence: "provider-specific",
                    }),
                  }),
                ]);

                const decisionRequestsBefore = requests.filter(
                  (req) => req.path === "/v1/decisions",
                ).length;
                await warmPreparedDecisionHttp(
                  registry,
                  config,
                  batch,
                  decisionOptions({ agentId: "main" }),
                );
                expect(requests.filter((req) => req.path === "/v1/decisions")).toHaveLength(
                  decisionRequestsBefore,
                );

                const imageRejected = await evaluateDecisionV2InRegistry(
                  {
                    state: { type: "image", dataUri: "data:image/png;base64,AA==" },
                    questions: {
                      visible: { type: "boolean", instructions: "Is the parcel visible?" },
                    },
                  },
                  decisionOptions({ agentId: "main" }),
                  registry,
                  config,
                );
                expect(imageRejected).toEqual({
                  status: "unavailable",
                  reason: "unsupported-input",
                });
                expect(requests.filter((req) => req.path === "/v1/decisions")).toHaveLength(
                  decisionRequestsBefore,
                );

                const outcome = await evaluateDecisionV2InRegistry(
                  batch,
                  decisionOptions({ agentId: "main" }),
                  registry,
                  config,
                );
                expect(
                  outcome,
                  outcome.status === "unavailable" ? outcome.reason : undefined,
                ).toMatchObject({
                  status: "ok",
                  result: {
                    model: "clef-flash-4bit",
                    answers: {
                      urgent: { type: "boolean", probabilityTrue: 0.99 },
                      route: {
                        type: "choice",
                        choice: "ops",
                        confidence: 0.96,
                        probabilities: { ops: 0.98, sales: 0.02 },
                      },
                      severity: {
                        type: "score",
                        score: 1.9,
                        confidence: 0.9,
                        probabilities: [0.02, 0.06, 0.92],
                      },
                    },
                    usage: { inputTokens: 84, outputTokens: 0 },
                  },
                  provenance: { providerId: "omlx" },
                });
                const decisionCall = requests.find((req) => req.path === "/v1/decisions");
                expect(decisionCall).toEqual({
                  method: "POST",
                  path: "/v1/decisions",
                  auth: apiKey ? `Bearer ${apiKey}` : undefined,
                  body: {
                    model: "clef-flash-4bit",
                    input: "Checkout is returning HTTP 500 for all users.",
                    questions: [
                      {
                        type: "predicate",
                        name: "urgent",
                        instructions: "Is this an urgent outage?",
                      },
                      {
                        type: "choice",
                        name: "route",
                        instructions: "Which team should handle this?",
                        choices: [
                          { value: "ops", description: "Operations" },
                          { value: "sales", description: "Sales" },
                        ],
                      },
                      {
                        type: "score",
                        name: "severity",
                        instructions: "Rate severity",
                        levels: [
                          { label: "0", description: "Low" },
                          { label: "1", description: "Medium" },
                          { label: "2", description: "Critical" },
                        ],
                      },
                    ],
                  },
                });
              } finally {
                prepareDecisionProviderReload(registry, new Set(["omlx"]));
                for (const record of registry.plugins) {
                  await getPluginInstance(record)?.dispose();
                }
              }
            },
          );
        } finally {
          await resetDecisionTestRuntime();
        }
      },
    );
  },
);
