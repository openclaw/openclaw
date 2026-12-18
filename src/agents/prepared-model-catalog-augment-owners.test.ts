import { describe, expect, it, vi } from "vitest";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { copyProviderCatalogOutcomes } from "../plugins/provider-catalog-result.js";
import { withFetchPreconnect } from "../test-utils/fetch-mock.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { registerProviderPlugin } from "../test-utils/plugin-registration.js";
import { discoverAuthStorageFacts } from "./agent-model-discovery.js";
import { modelDefinition } from "./model-auth.fixtures.test-support.js";
import { buildPreparedModelCatalogSnapshot } from "./model-catalog.js";
import { createProviderApiKeyResolver } from "./models-config.providers.secrets.js";
import { listCatalogAugmentPluginIds } from "./prepared-model-catalog-augment-owners.js";

const env = { OPENCLAW_STATE_DIR: "/tmp/openclaw-augment-owners-state" };

function listAugmenters(config: OpenClawConfig, providerIds: readonly string[] = []) {
  return listCatalogAugmentPluginIds({
    metadata: loadPluginMetadataSnapshot({ config, env, workspaceDir: "/tmp/openclaw-augment" }),
    config,
    env,
    providerIds,
  });
}

function augmenters(config: OpenClawConfig, providerIds: readonly string[] = []) {
  return listAugmenters(config, providerIds).withInput;
}

describe("catalog augment owners", () => {
  it("loads no bundled augmenter without input", () => {
    expect(listAugmenters({})).toEqual({
      withInput: [],
      withoutInput: ["clawrouter", "ollama", "rerank"],
    });
  });

  it("loads rerank for a configured reranker row", () => {
    expect(
      augmenters({
        models: {
          providers: {
            rerank: { baseUrl: "http://127.0.0.1:9/v1", models: [modelDefinition("bge-reranker")] },
          },
        },
      }),
    ).toEqual(["rerank"]);
  });

  it.each(["ollama/llama3.2", "ollama-cloud/gpt-oss:120b", "Ollama/llama3.2@work"])(
    "loads ollama for the configured model ref %s",
    (model) => {
      expect(augmenters({ agents: { defaults: { model } } })).toEqual(["ollama"]);
    },
  );

  it("loads clawrouter for a configured row or a credentialed provider", () => {
    expect(
      augmenters({
        models: {
          providers: {
            clawrouter: {
              baseUrl: "https://clawrouter.invalid/v1",
              models: [modelDefinition("openai/gpt-6-luna")],
            },
          },
        },
      }),
    ).toEqual(["clawrouter"]);
    expect(augmenters({}, ["clawrouter"])).toEqual(["clawrouter"]);
  });

  it("loads a bundled owner without input only when its static manifest rows publish", () => {
    const catalog = (discovery?: "static" | "runtime") => ({
      runtimeAugment: true,
      providers: { [`${discovery}-rows`]: { models: [{ id: "row" }] } },
      ...(discovery ? { discovery: { [`${discovery}-rows`]: discovery } } : {}),
    });
    const metadata = createPluginMetadataSnapshotFixture({
      plugins: (["static", "runtime", undefined] as const).map((discovery) => ({
        id: `${discovery}-rows`,
        origin: "bundled" as const,
        providers: [`${discovery}-rows`],
        modelCatalog: catalog(discovery),
      })),
    });
    expect(listCatalogAugmentPluginIds({ metadata, config: {}, providerIds: [] })).toEqual({
      withInput: ["static-rows", "undefined-rows"],
      withoutInput: ["runtime-rows"],
    });
  });

  it("always loads an enabled third-party owner, as before input-scoped loading", () => {
    const metadata = createPluginMetadataSnapshotFixture({
      plugins: [
        { id: "declares-provider", origin: "global", providers: ["declares-provider"] },
        {
          id: "runtime-augment",
          origin: "config",
          providers: ["runtime-augment"],
          modelCatalog: { runtimeAugment: true, discovery: { "runtime-augment": "runtime" } },
        },
      ],
    });
    expect(listCatalogAugmentPluginIds({ metadata, config: {}, providerIds: [] })).toEqual({
      withInput: ["declares-provider", "runtime-augment"],
      withoutInput: [],
    });
  });

  it("keeps a disabled owner unloaded and out of the idle set", () => {
    const listed = listAugmenters({ plugins: { entries: { ollama: { enabled: false } } } }, [
      "ollama",
    ]);
    expect(listed.withInput).toEqual([]);
    expect(listed.withoutInput).not.toContain("ollama");
  });
});

it("scopes Ollama task exclusions to the selected credential profile", async () => {
  const state = await createOpenClawTestState({ label: "ollama-augment" });
  try {
    const registered = await registerProviderPlugin({
      plugin: await loadBundledProviderPlugin("ollama"),
      id: "ollama",
      name: "Ollama",
    });
    const provider = registered.providers.find((item) => item.id === "ollama");
    if (!provider?.catalog) {
      throw new Error("Ollama catalog missing");
    }
    const catalog = provider.catalog;
    const calls: string[] = [];
    const baseUrl = "https://ollama-profile.example";
    const checks: boolean[][] = [];
    vi.stubGlobal(
      "fetch",
      withFetchPreconnect(
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : input.toString());
          calls.push(url.pathname);
          checks.push([
            url.origin === baseUrl,
            new Headers(init?.headers).get("authorization") === "Bearer synthetic-catalog-key",
          ]);
          return Response.json(
            url.pathname === "/api/tags"
              ? { models: [{ name: "shared:latest", capabilities: ["embedding"] }] }
              : { model_info: { "general.parameter_count": 500_000_000 } },
          );
        }),
      ),
    );
    const config: OpenClawConfig = {
      models: {
        providers: {
          ollama: {
            baseUrl,
            api: "ollama",
            models: ["shared", "shared:other"].map((id) => modelDefinition(id)),
          },
        },
      },
    };
    const catalogEnv = { OPENCLAW_STATE_DIR: state.stateDir };
    const agentDir = state.agentDir();
    const workspaceDir = state.workspaceDir;
    const stored = (profileId: string) => ({
      version: 1,
      profiles: {
        [profileId]: { type: "api_key" as const, provider: "ollama", key: "synthetic-catalog-key" },
      },
    });
    const source = stored("ollama:source");
    const resolveKey = createProviderApiKeyResolver(catalogEnv, source, config);
    const result = await catalog.run({
      config,
      env: catalogEnv,
      resolveProviderApiKey: (id) => resolveKey(id ?? "ollama"),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
    const providerOutcomes = copyProviderCatalogOutcomes(result);
    expect(providerOutcomes).toContainEqual(
      expect.objectContaining({ provider: "ollama", profileId: "ollama:source", status: "ready" }),
    );
    const pluginMetadataSnapshot = loadPluginMetadataSnapshot({
      config,
      env: catalogEnv,
      workspaceDir,
    });
    for (const profileId of ["ollama:source", "ollama:other"]) {
      const auth = await discoverAuthStorageFacts(agentDir, {
        config,
        env: catalogEnv,
        preparedStore: stored(profileId),
        ambientCredentials: {},
      });
      const snapshot = await buildPreparedModelCatalogSnapshot({
        config,
        env: catalogEnv,
        agentDir,
        workspaceDir,
        authCredentials: auth.credentials,
        selectedProfileIds: auth.selectedProfileIds,
        models: [],
        providerIds: ["ollama"],
        metadataSnapshot: pluginMetadataSnapshot,
        providerOutcomes,
      });
      for (const rows of [snapshot.entries, snapshot.routeVariants]) {
        expect(
          rows
            .filter((entry) => entry.provider === "ollama")
            .toSorted((a, b) => a.id.localeCompare(b.id))
            .map((entry) => [entry.id, entry.parameterCount]),
        ).toEqual([
          ["shared", profileId === "ollama:source" ? undefined : 500_000_000],
          ["shared:other", 500_000_000],
        ]);
      }
    }
    expect(checks.every(([endpoint, authorized]) => endpoint && authorized)).toBe(true);
    expect(calls).toEqual([
      "/api/tags",
      "/api/show",
      "/api/show",
      "/api/show",
      "/api/show",
      "/api/show",
    ]);
  } finally {
    vi.unstubAllGlobals();
    await state.cleanup();
  }
});
