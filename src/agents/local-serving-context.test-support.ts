import { createServer, type RequestListener } from "node:http";
import { expect } from "vitest";
import type { AgentDefaultsConfig } from "../config/types.agent-defaults.js";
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

export async function withLocalServingContext(
  options: {
    label: string;
    provider: string;
    plugin: string;
    id: string;
    models?: AgentDefaultsConfig["models"];
    parameterCount?: number;
    handleRequest: RequestListener;
  },
  run: (checkBudget: (expected: number) => Promise<void>) => Promise<void>,
) {
  const { label, provider, plugin, id, models, parameterCount } = options;
  await withOpenClawTestState({ label }, async (state) => {
    const server = await reserveTestPortListener({
      offsets: [0],
      createListener: () => createServer(options.handleRequest),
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
        plugins: { allow: [plugin], slots: { memory: "none" } },
        agents: { defaults: { model: provider + "/" + id, ...(models && { models }) } },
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
      await run(async (expected) => {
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
        if (parameterCount !== undefined) {
          expect(resolved.model.parameterCount).toBe(parameterCount);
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
      });
    } finally {
      await closePreparedModelRuntimeSnapshots();
      server.listener.closeAllConnections();
      await server.releaseListener();
      await server.claim.release();
    }
  });
}
