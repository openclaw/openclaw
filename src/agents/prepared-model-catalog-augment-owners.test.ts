import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { modelDefinition } from "./model-auth.fixtures.test-support.js";
import { listCatalogAugmentPluginIds } from "./prepared-model-catalog-augment-owners.js";
import { makeSingleProviderConfig } from "./test-helpers/provider-model-fixture.js";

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
      augmenters(
        makeSingleProviderConfig("rerank", {
          baseUrl: "http://127.0.0.1:9/v1",
          models: [modelDefinition("bge-reranker")],
        }),
      ),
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
      augmenters(
        makeSingleProviderConfig("clawrouter", {
          baseUrl: "https://clawrouter.invalid/v1",
          models: [modelDefinition("openai/gpt-6-luna")],
        }),
      ),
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
