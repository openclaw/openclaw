import fs from "node:fs";
import path from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { writeJsonFile } from "../../../test/helpers/temp-repo.js";
import { resolveThinkingSelectionForModel } from "../../auto-reply/thinking.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { makePluginMetadataIndex } from "../../plugins/current-plugin-metadata.test-support.js";
import { writePersistedInstalledPluginIndex } from "../../plugins/installed-plugin-index-store-write.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { hasProfileDefaultOrigin } from "../../plugins/provider-manifest-defaults.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { prepareThinkingProfileFixture } from "../model-profile-thinking.test-support.js";
import {
  buildThinkingCatalog,
  resolveThinkingDefaultCore,
} from "../model-thinking-default-core.js";
import { createBundledStaticCatalogModelResolver } from "./model.static-catalog.js";

vi.mock("../../plugins/provider-manifest-defaults.generated.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../plugins/provider-manifest-defaults.generated.js")
  >()),
  PROVIDER_MANIFEST_MODEL_DEFAULTS: [
    {
      profileId: "fixture/cold-default",
      pluginId: "fixture",
      providerCatalogEntry: "./provider-discovery.ts",
      provider: "fixture",
      model: "model",
      defaultThinkingLevel: "high",
    },
  ],
}));

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeStateDatabaseForTest();
    vi.unstubAllEnvs();
    clearPluginMetadataLifecycleCaches();
    cleanup();
  }),
);
const lookup = { provider: "fixture", modelId: "model" };

beforeEach(clearPluginMetadataLifecycleCaches);

function fixture(rawDefault?: "high") {
  const root = tempDirs.make("openclaw-cold-catalog-");
  const bundledRoot = path.join(root, "bundled");
  const pluginRoot = path.join(bundledRoot, "fixture");
  const manifestPath = path.join(pluginRoot, "openclaw.plugin.json");
  const model = {
    id: "model",
    name: "Bundled model",
    reasoning: true,
    input: ["text"],
    contextWindow: 32_768,
    maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsTools: true, ...(rawDefault ? { defaultThinkingLevel: rawDefault } : {}) },
  };
  const manifest = {
    id: "fixture",
    configSchema: { type: "object" },
    providers: ["fixture"],
    providerCatalogEntry: "./provider-discovery.ts",
    modelCatalog: {
      providers: {
        fixture: {
          api: "openai-completions",
          baseUrl: "https://models.example/v1",
          models: [model],
        },
      },
      discovery: { fixture: "static" },
    },
  };
  writeJsonFile(path.join(pluginRoot, "package.json"), {
    name: "@fixture/cold-catalog",
    version: "1.0.0",
    openclaw: { extensions: ["./index.ts"] },
  });
  writeJsonFile(manifestPath, manifest);
  for (const entry of ["index.ts", "provider-discovery.ts"]) {
    fs.writeFileSync(path.join(pluginRoot, entry), 'throw new Error("runtime must not load");\n');
  }
  const env = {
    HOME: path.join(root, "home"),
    OPENCLAW_HOME: path.join(root, "home"),
    OPENCLAW_STATE_DIR: path.join(root, "state"),
    OPENCLAW_BUNDLED_PLUGINS_DIR: bundledRoot,
    OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
    OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS: "1",
    VITEST: "true",
  };
  assert(getGatewayPluginMetadataSnapshot() === undefined);
  return { root, env, manifest, manifestPath };
}

function useProcessEnvironment(env: NodeJS.ProcessEnv) {
  for (const [key, value] of Object.entries(env)) {
    vi.stubEnv(key, value);
  }
}

describe("cold bundled profile defaults", () => {
  it("admits the source before catalogless thinking without loading plugin code", () => {
    const { env } = fixture();
    const resolve = createBundledStaticCatalogModelResolver({ env });
    const row = resolve(lookup);
    expect(row?.compat).toMatchObject({ defaultThinkingLevel: "high", supportsTools: true });
    expect(hasProfileDefaultOrigin(row?.compat)).toBe(true);
    useProcessEnvironment(env);
    expect(resolveThinkingDefaultCore({ cfg: {}, provider: "fixture", model: "model" })).toBe(
      "high",
    );
    const catalog = buildThinkingCatalog({ cfg: {}, provider: "fixture", model: "model" });
    expect(
      resolveThinkingSelectionForModel({
        provider: "fixture",
        model: "model",
        catalog,
        agentRuntime: "openclaw",
        preparedModelProfile: prepareThinkingProfileFixture({
          provider: "fixture",
          modelId: "model",
          wireModelId: "model",
          level: "low",
        }),
      }),
    ).toMatchObject({ requestedLevel: "low", level: "low", requestedProfileDefault: true });
  });

  it.each(["high", "low"] as const)(
    "preserves an authored %s default without its source",
    (level) => {
      const { env } = fixture();
      useProcessEnvironment(env);
      const cfg: OpenClawConfig = {
        models: {
          providers: {
            fixture: {
              api: "openai-completions",
              baseUrl: "https://models.example/v1",
              models: [
                {
                  id: "model",
                  name: "Authored model",
                  reasoning: true,
                  input: ["text"],
                  contextWindow: 32_768,
                  maxTokens: 8192,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  compat: { defaultThinkingLevel: level },
                },
              ],
            },
          },
        },
      };
      const catalog = buildThinkingCatalog({ cfg, provider: "fixture", model: "model" });
      expect(hasProfileDefaultOrigin(catalog[0]?.compat)).toBe(false);
      expect(resolveThinkingDefaultCore({ cfg, provider: "fixture", model: "model" })).toBe(level);
    },
  );

  it.each([
    { enabled: false },
    { entries: { fixture: { enabled: false } } },
    { deny: ["fixture"] },
    { allow: ["other"] },
  ] satisfies NonNullable<OpenClawConfig["plugins"]>[])(
    "keeps configured plugin policy authoritative: %j",
    (plugins) => {
      const { env } = fixture();
      expect(
        createBundledStaticCatalogModelResolver({ env, cfg: { plugins } })(lookup),
      ).toBeUndefined();
    },
  );

  it("does not let a persisted same-id external plugin replace the bundled fallback", async () => {
    const { root, env, manifestPath } = fixture("high");
    const externalRoot = path.join(root, "external", "fixture");
    writeJsonFile(path.join(externalRoot, "openclaw.plugin.json"), {
      id: "fixture",
      configSchema: { type: "object" },
      modelCatalog: {
        providers: {
          fixture: {
            api: "openai-completions",
            baseUrl: "https://external.example/v1",
            models: [{ id: "model", compat: { defaultThinkingLevel: "low" } }],
          },
        },
      },
    });
    const index = makePluginMetadataIndex("fixture");
    Object.assign(index.plugins[0]!, {
      rootDir: externalRoot,
      manifestPath: path.join(externalRoot, "openclaw.plugin.json"),
    });
    await writePersistedInstalledPluginIndex(index, { env });
    const row = createBundledStaticCatalogModelResolver({ env })(lookup);
    expect(row?.baseUrl).toBe("https://models.example/v1");
    expect(row?.compat?.defaultThinkingLevel).toBe("high");
    expect(hasProfileDefaultOrigin(row?.compat)).toBe(true);

    fs.unlinkSync(manifestPath);
    clearPluginMetadataLifecycleCaches();
    expect(createBundledStaticCatalogModelResolver({ env })(lookup)).toBeUndefined();
  });

  it("reuses cold facts until the existing metadata lifecycle clears them", () => {
    const { env, manifest, manifestPath } = fixture();
    const resolve = createBundledStaticCatalogModelResolver({ env });
    const before = resolve(lookup);
    manifest.modelCatalog.providers.fixture.models[0]!.name = "Next bundled model";
    writeJsonFile(manifestPath, manifest);
    expect(resolve(lookup)?.name).toBe("Bundled model");
    expect(resolve(lookup)?.compat).toBe(before?.compat);

    clearPluginMetadataLifecycleCaches();
    const after = resolve(lookup);
    expect(after?.name).toBe("Next bundled model");
    expect(after?.compat).not.toBe(before?.compat);
    expect(hasProfileDefaultOrigin(after?.compat)).toBe(true);
  });
});
