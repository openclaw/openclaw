import { createServer } from "node:http";
import { expect, it } from "vitest";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildModelsListResult } from "../gateway/server-methods/models-list-result.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { resolveCompactionContextTokenBudget } from "./embedded-agent-runner/compaction-runtime-context.js";
import { resolveExplicitModelWithRegistry } from "./embedded-agent-runner/model.registry-resolution.js";
import { resolveEmbeddedRuntimeModelPolicy } from "./embedded-agent-runner/run/setup.js";
import { resolvePublishedModelCatalogOwner } from "./prepared-model-catalog-owner.js";
import { loadPublishedPreparedModelCatalogOwnerSnapshot } from "./prepared-model-catalog.js";
import { getPreparedModelRuntimeAuthMaterializations } from "./prepared-model-runtime-auth.js";
import { closePreparedModelRuntimeSnapshots } from "./prepared-model-runtime.lifecycle.js";

it.each([
  ["meta.n_ctx", (slot: number) => ({ meta: { n_ctx: slot, n_ctx_train: 40960 } })],
  ["context_length", (slot: number) => ({ context_length: slot, meta: { n_ctx_train: 40960 } })],
])(
  "bounds the llmman picker, runtime and compaction by the current slot (%s)",
  async (_shape, shape) => {
    const provider = "llmman";
    await withOpenClawTestState({ label: "llmman-serving-context" }, async (state) => {
      const id = "local";
      let slot = 32768;
      const server = await reserveTestPortListener({
        offsets: [0],
        createListener: () =>
          createServer((req, res) => {
            res.setHeader("Content-Type", "application/json");
            if (req.url === "/v1/models") {
              const data = [{ id, ...shape(slot) }];
              if (slot === 8192) {
                data.unshift({ id, ...shape(32768) });
              }
              res.end(JSON.stringify({ data }));
              return;
            }
            res.writeHead(404).end();
          }),
      });
      try {
        const saved: ModelDefinitionConfig = {
          id,
          name: id,
          input: ["text"],
          reasoning: false,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 40960,
          contextTokens: 16000,
          maxTokens: 2048,
        };
        const config: OpenClawConfig = {
          plugins: { allow: ["llmman"], slots: { memory: "none" } },
          agents: { defaults: { model: provider + "/" + id, models: { "llmman/*": {} } } },
          models: {
            providers: {
              [provider]: {
                baseUrl: `http://127.0.0.1:${server.claim.port}/v1`,
                api: "openai-completions",
                apiKey: provider + "-local",
                models: [saved],
              },
            },
          },
        };
        for (const [current, expected] of [
          [32768, 16000],
          [8192, 8192],
          [2048, 2048],
          [32768, 16000],
        ] as const) {
          slot = current;
          const snapshot = await loadPublishedPreparedModelCatalogOwnerSnapshot({
            config,
            agentId: "main",
            agentDir: state.agentDir("main"),
            workspaceDir: state.workspaceDir,
            env: state.env,
            refreshFullCatalog: true,
            providerDiscoveryProviderIds: [provider],
          });
          const result = await buildModelsListResult({
            source: {
              kind: "published",
              owner: {
                ...resolvePublishedModelCatalogOwner(snapshot),
                authMaterializations: getPreparedModelRuntimeAuthMaterializations(snapshot),
              },
            },
            params: { provider, view: "all", includeDetails: true },
          });
          const row = result.models.find((m) => m.id === id);
          expect(row?.contextTokens ?? row?.contextWindow).toBe(expected);
          const { modelRegistry } = snapshot.createStores(snapshot.readPublishedModels?.());
          const selection = { provider, modelId: id };
          const resolved = resolveExplicitModelWithRegistry({
            ...selection,
            cfg: config,
            modelRegistry,
            manifestAlias: { provider },
          });
          if (resolved?.kind !== "resolved") {
            throw new Error(`Could not resolve ${provider}/${id}`);
          }
          const policy = () =>
            resolveEmbeddedRuntimeModelPolicy({
              ...selection,
              cfg: config,
              runtimeModel: resolved.model,
              nativeModelOwned: false,
            });
          if (expected === 2048) {
            expect(policy).toThrow(/Model context window too small \(2048 tokens/);
          } else {
            expect(policy().contextTokenBudget).toBe(expected);
            expect(
              resolveCompactionContextTokenBudget({ config, ...selection, model: resolved.model }),
            ).toBe(expected);
          }
          expect(saved.contextTokens).toBe(16000);
        }
      } finally {
        await closePreparedModelRuntimeSnapshots();
        server.listener.closeAllConnections();
        await server.releaseListener();
        await server.claim.release();
      }
    });
  },
);
