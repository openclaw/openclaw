import fs from "node:fs";
import path from "node:path";
import { createAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { afterEach, expect, type Mock, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { ModelProviderConfig } from "../../config/types.models.js";
import {
  buildOpenAICompatibleLiveModels,
  clearLiveCatalogCacheForTests,
  type LiveModelCatalogFetchGuard,
} from "../../plugin-sdk/provider-catalog-live-runtime.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { runProviderCatalog } from "../../plugins/provider-discovery.js";
import type { ProviderPlugin } from "../../plugins/types.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { completionChunk } from "../simple-completion.test-support.js";
import { buildInlineProviderModels, completeInlineProviderModel } from "./model.inline-provider.js";

export function useProfileCatalog(
  provider: string,
  catalogFetch: Mock<LiveModelCatalogFetchGuard>,
  runtimeFiles: readonly string[],
) {
  const pluginDir = path.resolve(import.meta.dirname, "../../../extensions", provider);
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
    afterEach(async () => {
      catalogFetch.mockReset();
      clearLiveCatalogCacheForTests();
      await closeStateDatabaseForTest();
      vi.unstubAllEnvs();
      clearPluginMetadataLifecycleCaches();
      cleanup();
    }),
  );

  function runtimeRows(config: ModelProviderConfig) {
    return buildInlineProviderModels({ [provider]: config }).map((row) =>
      completeInlineProviderModel(row, config),
    );
  }

  function installColdManifest() {
    clearPluginMetadataLifecycleCaches();
    const root = tempDirs.make(`openclaw-${provider}-profile-`);
    const bundledRoot = path.join(root, "bundled");
    const pluginRoot = path.join(bundledRoot, provider);
    fs.mkdirSync(pluginRoot, { recursive: true });
    for (const file of ["openclaw.plugin.json", "package.json"]) {
      fs.copyFileSync(path.join(pluginDir, file), path.join(pluginRoot, file));
    }
    for (const file of runtimeFiles) {
      fs.writeFileSync(
        path.join(pluginRoot, file),
        'throw new Error("cold lookup loaded runtime");\n',
      );
    }
    vi.stubEnv("HOME", root);
    vi.stubEnv("OPENCLAW_HOME", root);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
    vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledRoot);
    vi.stubEnv("OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR", "1");
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "0");
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS", "1");
    vi.stubEnv("VITEST", "true");
    expect(getGatewayPluginMetadataSnapshot()).toBeUndefined();
    return bundledRoot;
  }

  async function listModels(
    owner: ProviderPlugin,
    baseUrl: string,
    modelId: string,
    preview: string,
  ) {
    const url = `${baseUrl}/models`;
    clearLiveCatalogCacheForTests();
    catalogFetch.mockResolvedValueOnce({
      response: Response.json({ data: [{ id: modelId }, { id: preview }] }),
      finalUrl: url,
      release: async () => {},
    });
    const listing = await runProviderCatalog({
      provider: owner,
      config: {},
      env: {},
      resolveProviderApiKey: () => ({ apiKey: "synthetic-key" }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
    expect(catalogFetch).toHaveBeenCalledWith(expect.objectContaining({ url }));
    return listing;
  }

  function accountOptOutRows(registered: ModelProviderConfig, modelId: string, preview: string) {
    const models = buildOpenAICompatibleLiveModels(
      [{ id: modelId, capabilities: { thinking: { supported: false } } }, { id: preview }],
      registered,
      undefined,
      undefined,
      "account",
    );
    return runtimeRows({ ...registered, models });
  }

  return { pluginDir, installColdManifest, runtimeRows, listModels, accountOptOutRows };
}

export function createProfileTransport(modelId: string) {
  const requests: Request[] = [];
  const host = createAiTransportHost({
    ...getAiTransportHost(),
    buildModelFetch: () => async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(completionChunk("ok", modelId), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return { host, requests };
}
