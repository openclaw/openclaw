import path from "node:path";
import { expect, vi } from "vitest";
import { resolveAgentDir } from "../agents/agent-scope.js";
import {
  activateDecisionRegistry,
  decisionOptions,
  resetDecisionTestRuntime,
} from "../agents/decision-inference.test-support.js";
import { acquireAgentRunPreparedModelRuntime } from "../agents/prepared-model-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareDecisionProviderReload } from "./provider-reload.js";
import type { DecisionBatchV2 } from "./types-v2.js";

function rerankConfig(root: string, origin: string, apiKey?: string) {
  return {
    agents: {
      defaults: {
        workspace: path.join(root, "workspace"),
        decisionModel: "rerank/bge-reranker-v2-m3",
      },
    },
    models: {
      providers: {
        rerank: {
          baseUrl: origin + "/v1",
          ...(apiKey ? { apiKey } : {}),
          models: [
            {
              id: "bge-reranker-v2-m3",
              name: "BGE reranker v2 m3",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              maxTokens: 1,
            },
          ],
        },
      },
    },
    plugins: { allow: ["rerank"], slots: { memory: "none" } },
  } satisfies OpenClawConfig;
}

type Recorded = { path?: string; auth?: string; body: Record<string, unknown> };
type Run = Awaited<ReturnType<typeof acquireAgentRunPreparedModelRuntime>>;

export async function warmRerankDecision(
  config: OpenClawConfig,
  registry: Awaited<ReturnType<typeof activateDecisionRegistry>>,
  batch: DecisionBatchV2,
) {
  const { executePreparedDecision } = await import("../agents/decision-inference.js");
  const registration = registry.providers.find(({ provider }) => provider.id === "rerank");
  const provider = registry.decisionProviders.find(({ host }) => host.provider.id === "rerank")
    ?.host.provider;
  if (!registration || provider?.contractVersion !== 2) {
    throw new Error("Missing prepared rerank provider");
  }
  // Exercise credential preparation and the plugin's own lazy HTTP import without sending
  // a request or teaching the provider which payload dialect this server accepts.
  const denyDispatch = vi.fn(() => false);
  const options = decisionOptions({ agentId: "main" });
  const outcome = await executePreparedDecision({
    provider: {
      ...provider,
      evaluate: (input, context) =>
        provider.evaluate(input, { ...context, isAdmissible: denyDispatch }),
    },
    registration,
    batch,
    modelId: "bge-reranker-v2-m3",
    config,
    options,
    signal: options.signal,
    deadlineMonotonicMs: Number.POSITIVE_INFINITY,
    isAdmissible: () => true,
    resolveReasoning: () => undefined,
  });
  expect(denyDispatch).toHaveBeenCalled();
  expect(outcome).toEqual({ status: "unavailable", reason: "transport" });
}

export async function withRerank(
  field: "documents" | "texts",
  apiKey: string | undefined,
  onRequest: (requests: Recorded[]) => void,
  use: (ctx: {
    config: OpenClawConfig;
    registry: Awaited<ReturnType<typeof activateDecisionRegistry>>;
    run: Run;
    requests: Recorded[];
  }) => Promise<void>,
) {
  await withOpenClawTestState(
    {
      env: {
        OPENCLAW_BUNDLED_PLUGINS_DIR: path.resolve("extensions"),
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
        RERANK_API_KEY: undefined,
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
              const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
              requests.push({ path: request.url, auth: request.headers.authorization, body });
              onRequest(requests);
              const documents = body[field];
              if (!Array.isArray(documents)) {
                response.writeHead(422).end();
                return;
              }
              const scores = documents.map((_, index) => [0.91, 0.62, 0.08][index] ?? 0);
              response.setHeader("content-type", "application/json");
              response.end(
                JSON.stringify(
                  field === "texts"
                    ? scores.map((score, index) => ({ index, score })).toReversed()
                    : {
                        results: scores
                          .map((relevance_score, index) => ({ index, relevance_score }))
                          .toReversed(),
                      },
                ),
              );
            });
          },
          async (origin) => {
            const config = rerankConfig(state.root, origin, apiKey);
            const registry = await activateDecisionRegistry(config, {
              onlyPluginIds: ["rerank"],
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
                  workspaceDir: config.agents.defaults.workspace,
                  loadRuntimePlugins: true,
                  runtimePluginSelections: [
                    { provider: "rerank", modelId: "bge-reranker-v2-m3", agentId: "main" },
                  ],
                },
                { catalogMode: "static" },
              );
              await use({ config, registry, run, requests });
            } finally {
              prepareDecisionProviderReload(registry, new Set(["rerank"]));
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
}
