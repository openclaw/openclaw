import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { withServer } from "../plugin-sdk/test-helpers/http-test-server.js";
import { capturePluginRegistration } from "../plugins/captured-registration.js";
import { augmentModelCatalogWithProviderPlugins } from "../plugins/provider-catalog-augment.js";
import { copyProviderCatalogOutcomes } from "../plugins/provider-catalog-result.js";
import type { ProviderPlugin } from "../plugins/types.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { discoverAuthStorageFacts } from "./agent-model-discovery.js";
import { modelDefinition } from "./model-auth.fixtures.test-support.js";
import { createProviderApiKeyResolverFromPreparedCredentials } from "./models-config.providers.secrets.js";

const fixture = vi.hoisted(() => ({ providers: [] as ProviderPlugin[] }));
// Replace plugin lookup only; the registered provider owns HTTP discovery and augmentation.
vi.mock("../plugins/providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/providers.js")>()),
  resolveCatalogHookProviderPluginIds: () => ["ollama"],
}));
vi.mock("../plugins/provider-hook-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-hook-runtime.js")>()),
  resolveProviderPluginsForHooks: () => fixture.providers,
}));

it.each([
  ["tag", false],
  ["implicit latest", false],
  ["show", false],
  ["fresh completion", true],
  ["different tag", true],
  ["exact denied", false],
  ["exact allowed", true],
  ["unknown", true],
  ["other tenant", true],
  ["other profile", true],
  ["other credential", true],
  ["other provider", true],
  ["other endpoint", true],
] as const)(
  "keeps discovery task evidence during configured augmentation (%s)",
  async (scenario, eligible) => {
    const { default: plugin } = await loadBundledPluginFacade<{
      default: Parameters<typeof capturePluginRegistration>[0];
    }>({ pluginId: "ollama", artifactBasename: "index.js" });
    const provider = expectDefined(
      capturePluginRegistration(plugin).providers.find((entry) => entry.id === "ollama"),
      "Ollama provider",
    );
    const id = scenario === "different tag" ? "shared:2" : "shared";
    const denied = ["embedding"];
    const allowed = ["completion"];
    const models = scenario.startsWith("exact")
      ? [
          { name: "shared:latest", capabilities: scenario === "exact denied" ? allowed : denied },
          { name: "shared", capabilities: scenario === "exact denied" ? denied : allowed },
        ]
      : [
          {
            name: scenario === "implicit latest" ? "shared:latest" : "shared",
            capabilities: scenario === "show" || scenario === "unknown" ? undefined : denied,
          },
        ];
    let discovery = true;
    const authorized: boolean[] = [];
    let tags = 0;
    let shows = 0;
    await withServer(
      (req, res) => {
        const expectedKey =
          !discovery && scenario === "other credential" ? "synthetic-second" : "synthetic-first";
        authorized.push(req.headers.authorization === `Bearer ${expectedKey}`);
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/api/tags") {
          tags++;
          res.end(JSON.stringify({ models }));
          return;
        }
        if (req.url !== "/api/show") {
          res.writeHead(404).end();
          return;
        }
        shows++;
        const capabilities =
          discovery && scenario === "show"
            ? ["reranking"]
            : !discovery && scenario === "fresh completion"
              ? allowed
              : undefined;
        res.end(
          JSON.stringify({ capabilities, model_info: { "general.parameter_count": 500_000_000 } }),
        );
      },
      async (baseUrl) => {
        const ollama = { baseUrl, headers: { "X-Tenant": "first" }, models: [modelDefinition(id)] };
        const config = { models: { providers: { ollama } } };
        fixture.providers = [provider];
        const resolveFor = async (profileId: string, key: string) => {
          const auth = await discoverAuthStorageFacts("unused", {
            config,
            env: {},
            ambientCredentials: {},
            preparedStore: {
              version: 1,
              profiles: { [profileId]: { type: "api_key", provider: "ollama", key } },
            },
          });
          const resolve = createProviderApiKeyResolverFromPreparedCredentials(
            {},
            auth.credentials,
            config,
            undefined,
            auth.selectedProfileIds,
          );
          return (providerId?: string) => resolve(providerId ?? "ollama");
        };
        const resolveProviderApiKey = await resolveFor("ollama:one", "synthetic-first");
        const result = await provider.catalog?.run({
          config,
          env: {},
          resolveProviderApiKey,
          resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
        });
        const providerOutcomes = copyProviderCatalogOutcomes(result);
        const outcome = expectDefined(providerOutcomes[0], "catalog outcome");
        expect(outcome.profileId).toEqual("ollama:one");
        expect(outcome.modelIdCatalog?.modelIds).toEqual(models.map((model) => model.name));
        discovery = false;
        if (scenario === "other tenant") {
          ollama.headers["X-Tenant"] = "second";
        }
        if (scenario === "other endpoint" && outcome.modelIdCatalog) {
          outcome.modelIdCatalog.baseUrl += "/other";
        }
        if (scenario === "other provider") {
          outcome.provider = "other";
        }
        const entries = await augmentModelCatalogWithProviderPlugins({
          providerOutcomes,
          config,
          env: {},
          context: {
            config,
            env: {},
            resolveProviderApiKey: await resolveFor(
              scenario === "other profile" ? "ollama:two" : "ollama:one",
              scenario === "other credential" ? "synthetic-second" : "synthetic-first",
            ),
            entries: [{ provider: "ollama", id, name: id }],
          },
        });
        if (eligible) {
          expect(entries).toMatchObject([{ id, parameterCount: 500_000_000 }]);
        } else {
          expect(entries).toEqual([]);
        }
        expect(authorized.every(Boolean)).toBe(true);
        expect({ tags, shows }).toEqual({ tags: 1, shows: models.length + 1 });
      },
    );
  },
);
