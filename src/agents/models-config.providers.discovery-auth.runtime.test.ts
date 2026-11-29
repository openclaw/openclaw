import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginManifestRecordFixture } from "../plugins/plugin-metadata.test-support.js";
import type { ProviderPlugin } from "../plugins/types.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { addCatalogOAuthRuntimeOwners } from "./models-config.providers.discovery-auth.runtime.js";

const id = "fixture-provider";
const profileId = `${id}:oauth`;
const keyId = `${id}:key`;
const manifest = createPluginManifestRecordFixture({
  id,
  providers: [id],
  modelCatalog: {
    providers: {
      [id]: { baseUrl: "https://provider.invalid/v1", api: "openai-completions", models: [] },
    },
    discovery: { [id]: "refreshable" },
  },
});
const provider: ProviderPlugin = {
  id,
  pluginId: id,
  label: "Fixture provider",
  auth: [{ id: "oauth", kind: "oauth", label: "OAuth", run: async () => ({ profiles: [] }) }],
  catalog: { order: "simple", run: async () => null },
};
function owners(
  options: {
    fresh?: boolean;
    apiKeyFirst?: boolean;
    eligible?: boolean;
    registered?: boolean;
    config?: OpenClawConfig;
  } = {},
) {
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      [profileId]: {
        type: "oauth",
        provider: id,
        access: "fixture-access",
        refresh: "fixture-refresh",
        expires: Date.now() + (options.fresh ? 3_600_000 : -60_000),
      },
      [keyId]: { type: "api_key", provider: id, key: "fixture-key" },
    },
    order: { [id]: options.apiKeyFirst ? [keyId, profileId] : [profileId, keyId] },
  };
  const runtimePluginIds = new Set(["existing-runtime"]);
  const config = options.config ?? {};
  addCatalogOAuthRuntimeOwners({
    providers: [provider],
    providerIds: [id],
    discoveryScope: new Map(options.eligible === false ? [] : [[id, [id]]]),
    registered: new Set(options.registered ? [id] : []),
    runtimePluginIds,
    manifests: new Map([[id, manifest]]),
    config,
    sourceConfig: config,
    authStore: store,
    env: {},
  });
  return [...runtimePluginIds];
}

describe("lightweight catalog OAuth admission", () => {
  it("upgrades only the descriptor whose selected local OAuth credential needs renewal", () => {
    expect(owners()).toEqual(["existing-runtime", id]);
  });

  it.each([
    { fresh: true },
    { apiKeyFirst: true },
    { eligible: false },
    { registered: true },
    { config: { models: { mode: "replace" } } },
    {
      config: {
        models: { providers: { [id]: { baseUrl: "https://unrelated.invalid/v1", models: [] } } },
      },
    },
  ] satisfies Parameters<typeof owners>[0][])(
    "retains the existing registration for %j",
    (options) => {
      expect(owners(options)).toEqual(["existing-runtime"]);
    },
  );
});
