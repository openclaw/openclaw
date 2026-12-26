import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createWebFetchTool } from "../agents/tools/web-fetch.js";
import * as webGuardedFetch from "../agents/tools/web-guarded-fetch.js";
import { createWebSearchTool } from "../agents/tools/web-search.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { clearActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";
import { withEnvAsync } from "../test-utils/env.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  return clearActivePluginRegistry();
});

it.each(["configured", "automatic"])(
  "keeps %s search and explicit-only fetch consistent inside and outside the sandbox",
  async (selection) => {
    vi.spyOn(webGuardedFetch, "fetchWithWebToolsNetworkGuard").mockRejectedValue(
      new Error("direct fetch failed"),
    );
    const root = tempDirs.make("web-provider-sandbox-");
    const pluginId = "external-web-fixture";
    const pluginDir = path.join(root, pluginId);
    fs.mkdirSync(pluginDir);
    fs.writeFileSync(
      path.join(pluginDir, "openclaw.plugin.json"),
      JSON.stringify({
        id: pluginId,
        contracts: { webSearchProviders: [pluginId], webFetchProviders: [pluginId] },
        configSchema: { type: "object", properties: {} },
      }),
    );
    fs.writeFileSync(
      path.join(pluginDir, "index.cjs"),
      `const provider = {
    id: "external-web-fixture", label: "Fixture", hint: "Fixture", envVars: [],
    placeholder: "", signupUrl: "https://example.invalid", credentialPath: "",
    getConfiguredCredentialValue: () => "fixture", getCredentialValue: () => "fixture", setCredentialValue() {},
    createTool() {
      return { description: "Fixture", parameters: {}, execute: async (args) =>
        args.query ? { query: args.query } : { text: "fixture fetch body" }
      };
    },
  };
  module.exports = { id: provider.id, register(api) {
    api.registerWebSearchProvider(provider);
    api.registerWebFetchProvider(provider);
  }};`,
    );
    const provider = selection === "configured" ? pluginId : undefined;
    const config: OpenClawConfig = {
      plugins: {
        allow: [pluginId],
        load: { paths: [pluginDir] },
        entries: { [pluginId]: { enabled: true } },
      },
      tools: { web: { search: { provider }, fetch: { provider, cacheTtlMinutes: 0 } } },
    };
    setActivePluginRegistry(createEmptyPluginRegistry(), undefined, "default", root);
    await withEnvAsync(
      { OPENCLAW_STATE_DIR: path.join(root, "state"), OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
      async () => {
        for (const sandboxed of [false, true]) {
          const options = {
            config,
            sandboxed,
            lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
          };
          const search = await createWebSearchTool(options)?.execute("search", {
            query: "fixture search",
          });
          expect(search?.details).toMatchObject({
            provider: pluginId,
            data: { query: "fixture search" },
          });
          const fetch = createWebFetchTool(options)?.execute("fetch", {
            url: `https://example.com/${selection}`,
          });
          if (!provider) {
            await expect(fetch).rejects.toThrow("direct fetch failed");
            continue;
          }
          expect((await fetch)?.details).toMatchObject({
            externalContent: { provider: pluginId },
            text: expect.stringContaining("fixture fetch body"),
          });
        }
      },
    );
  },
);
