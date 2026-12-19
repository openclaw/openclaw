import { expect, it } from "vitest";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import {
  captureProviderCatalogExpiries,
  withProviderCatalogExpiry,
} from "../plugins/provider-catalog-expiry.js";
import type { ProviderPlugin } from "../plugins/types.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { resolveCompactionContextTokenBudget } from "./embedded-agent-runner/compaction-runtime-context.js";
import { modelCatalogRowToEntry } from "./model-catalog-entry.js";
import { applyModelServingContextLimit } from "./model-serving-context.js";

it("bounds authored llama-server context only by current same-route ready chat peers", async () => {
  const provider = "llama-cpp",
    id = "shared";
  const { default: llama } = await loadBundledPluginFacade<{ default: ProviderPlugin }>({
    pluginId: provider,
    artifactBasename: "provider-discovery.js",
  });
  const catalog = llama.catalog;
  if (!catalog) {
    throw new Error("Missing llama-cpp catalog hook");
  }
  const ready = {
    id,
    task: "chat",
    status: { value: "loaded" },
    meta: { n_ctx_train: 40960, n_ctx: 1024, n_params: 500000000 },
  };
  let data: Record<string, unknown>[] = [];
  let slot: number | undefined;
  const probes: string[] = [];
  await withServer(
    (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url?.startsWith("/props")) {
        probes.push(req.url);
      }
      res.end(JSON.stringify(req.url === "/models" ? { data } : { n_ctx: slot }));
    },
    async (origin) => {
      const baseUrl = origin + "/v1";
      const saved = {
        id,
        name: id,
        reasoning: false,
        input: ["text"] as ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 40960,
        contextTokens: 16000,
        maxTokens: 2048,
      };
      const config = { models: { providers: { [provider]: { baseUrl, models: [saved] } } } };
      const cold = { ...ready, status: { value: "unloaded" }, max_model_len: 512 };
      const mixed = [
        cold,
        { id: "excluded", task: "embedding" },
        { id: "excluded" },
        { ...ready, task: undefined, max_model_len: 128 },
        { ...ready, task: "embedding", max_model_len: 128 },
        { ...ready, enabled: false, max_model_len: 128 },
        { ...ready, status: { value: "loaded", failed: true }, max_model_len: 256 },
        ready,
        { ...ready, meta: { ...ready.meta, n_ctx: 2048 }, max_model_len: 6144 },
      ];
      for (const [rows, current, expected] of [
        [mixed, 8192, 6144],
        [mixed.toReversed(), undefined, 1024],
        [[ready], 8192, 8192],
        [[cold], 8192, 16000],
        [[], 8192, 16000],
      ] as const) {
        data = [...rows];
        slot = current;
        probes.length = 0;
        const { value, servingLimits } = await captureProviderCatalogExpiries(() =>
          withProviderCatalogExpiry(
            async () =>
              catalog.run({
                config,
                env: {},
                resolveProviderApiKey: () => ({ apiKey: undefined }),
                resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
              }),
            (result) => (result && "provider" in result ? [provider] : []),
          ),
        );
        if (!value || !("provider" in value)) {
          throw new Error("Missing catalog");
        }
        expect(value.provider.models).toHaveLength(1);
        expect(value.provider.models[0]?.contextTokens).toBe(16000);
        const model = applyModelServingContextLimit(
          { ...saved, baseUrl, api: "openai-completions", provider },
          servingLimits,
        );
        expect(modelCatalogRowToEntry(model).contextTokens).toBe(expected);
        expect(resolveCompactionContextTokenBudget({ config, provider, modelId: id, model })).toBe(
          expected,
        );
        expect(
          modelCatalogRowToEntry({ ...model, baseUrl: baseUrl + "/other" }).contextTokens,
        ).toBe(16000);
        expect(probes).toEqual(expected === 16000 ? [] : ["/props?model=shared&autoload=false"]);
      }
    },
  );
});
