import { createServer } from "node:http";
import { expect, it } from "vitest";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildModelsListResult } from "../gateway/server-methods/models-list-result.js";
import { recordLiveServingContextLimit } from "../plugins/provider-catalog-expiry.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { resolveExplicitModelWithRegistry } from "./embedded-agent-runner/model.registry-resolution.js";
import { resolveEmbeddedRuntimeModelPolicy } from "./embedded-agent-runner/run/setup.js";
import { resolvePublishedModelCatalogOwner } from "./prepared-model-catalog-owner.js";
import { loadPublishedPreparedModelCatalogOwnerSnapshot } from "./prepared-model-catalog.js";
import { getPreparedModelRuntimeAuthMaterializations } from "./prepared-model-runtime-auth.js";
import { closePreparedModelRuntimeSnapshots } from "./prepared-model-runtime.lifecycle.js";

it("refreshes oMLX serving and completion budgets without replacing authored ceilings", async () => {
  await withOpenClawTestState({ label: "omlx-serving-context" }, async (state) => {
    const saved: ModelDefinitionConfig = {
      id: "legacy",
      name: "legacy",
      input: ["text"],
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 40_960,
      maxTokens: 20_480,
    };
    const manual = { ...saved, contextTokens: 24_576, maxTokens: 4_096 };
    const rows = [
      saved,
      { ...saved, id: "unpin-window", contextWindow: undefined },
      { ...manual, id: "manual" },
      { ...manual, id: "manual-chat-first" },
      { ...saved, id: "missing" },
      { ...saved, id: "invalid" },
    ];
    const embedding = (id: string) => ({
      id,
      model_type: "embedding",
      max_model_len: 32_768,
      max_output_tokens: 512,
    });
    let served = 40_960;
    const server = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((req, res) => {
          if (req.url !== "/v1/models") {
            res.writeHead(404).end();
            return;
          }
          res.setHeader("content-type", "application/json");
          const chat = [...rows, { id: "fresh" }, { id: "fresh-chat-first" }].map(({ id }) => ({
            id,
            model_type: "llm",
            meta: id === "missing" ? { n_ctx: 8_192 } : undefined,
            max_model_len: id === "invalid" ? "16384" : id === "missing" ? undefined : served,
          }));
          res.end(
            JSON.stringify({
              data: [
                embedding("manual"),
                embedding("fresh"),
                ...chat,
                embedding("manual-chat-first"),
                embedding("fresh-chat-first"),
              ],
            }),
          );
        }),
    });
    const config: OpenClawConfig = {
      plugins: { allow: ["omlx"], slots: { memory: "none" } },
      agents: { defaults: { model: "omlx/legacy" } },
      models: {
        providers: {
          omlx: {
            baseUrl: `http://127.0.0.1:${server.claim.port}/v1`,
            api: "openai-completions",
            apiKey: "omlx-local",
            models: rows,
          },
        },
      },
    };
    try {
      for (served of [40_960, 16_384, 40_960, 65_536]) {
        const snapshot = await loadPublishedPreparedModelCatalogOwnerSnapshot({
          config,
          agentId: "main",
          agentDir: state.agentDir("main"),
          workspaceDir: state.workspaceDir,
          env: state.env,
          refreshFullCatalog: true,
          providerDiscoveryProviderIds: ["omlx"],
        });
        const result = await buildModelsListResult({
          source: {
            kind: "published",
            owner: {
              ...resolvePublishedModelCatalogOwner(snapshot),
              authMaterializations: getPreparedModelRuntimeAuthMaterializations(snapshot),
            },
          },
          params: { provider: "omlx", view: "all", includeDetails: true },
        });
        expect(result.providerOutcomes).toEqual(
          expect.arrayContaining([expect.objectContaining({ provider: "omlx", status: "ready" })]),
        );
        const { modelRegistry } = snapshot.createStores(snapshot.readPublishedModels?.());
        for (const [id, context, output] of [
          ["legacy", Math.min(served, 40_960), Math.min(served, 20_480)],
          ["fresh", served, served / 2],
          ["fresh-chat-first", served, served / 2],
          ["unpin-window", served, Math.min(served, 20_480)],
          ["manual", Math.min(served, 24_576), 4_096],
          ["manual-chat-first", Math.min(served, 24_576), 4_096],
          ["missing", 40_960, 20_480],
          ["invalid", 40_960, 20_480],
        ] as const) {
          const row = result.models.find((m) => m.id === id);
          expect(row?.contextTokens ?? row?.contextWindow, `published ${id}`).toBe(context);
          const selection = { provider: "omlx", modelId: id };
          const resolved = resolveExplicitModelWithRegistry({
            ...selection,
            cfg: config,
            modelRegistry,
            manifestAlias: { provider: "omlx" },
          });
          if (resolved?.kind !== "resolved") {
            throw new Error("unresolved oMLX model: " + id);
          }
          const policy = resolveEmbeddedRuntimeModelPolicy({
            ...selection,
            cfg: config,
            runtimeModel: resolved.model,
            nativeModelOwned: false,
          });
          expect(policy.contextTokenBudget, `run context ${id}`).toBe(context);
          expect(policy.effectiveModel.maxTokens, `run output ${id}`).toBe(output);
          if (served === 16_384 && (id === "legacy" || id === "manual")) {
            recordLiveServingContextLimit(
              {
                id,
                api: resolved.model.api,
                baseUrl: resolved.model.baseUrl,
                tokens: 16_384,
              },
              "omlx",
            );
          }
        }
      }
    } finally {
      await closePreparedModelRuntimeSnapshots();
      server.listener.closeAllConnections();
      await server.releaseListener();
      await server.claim.release();
    }
  });
});
