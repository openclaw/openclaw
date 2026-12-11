import { prepareProviderManifestModelDefaults } from "../plugins/provider-manifest-defaults.js";
import type { ProviderDefaultThinkingPolicyContext } from "../plugins/provider-thinking.types.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { prepareOpenClawModelProfiles } from "./model-profile.js";
import type { PreparedCandidateModelProfile } from "./model-profile.types.js";

/** Uses the real admitted-manifest producer; callers provide the fixture association table. */
export function prepareProfileOwnedThinkingRow(
  overrides: Partial<ModelCatalogEntry> = {},
): ModelCatalogEntry {
  const prepared = prepareProviderManifestModelDefaults({
    pluginId: "fixture",
    origin: "bundled",
    providerCatalogEntry: "catalog.ts",
    providerDiscoverySource: "/plugins/fixture/catalog.ts",
    modelCatalog: {
      providers: {
        fixture: {
          api: "openai-completions",
          baseUrl: "https://fixture.example/v1",
          models: [{ id: "model", reasoning: true }],
        },
      },
    },
  });
  return {
    ...prepared.modelCatalog!.providers!.fixture!.models[0]!,
    provider: "fixture",
    name: "Fixture model",
    ...overrides,
  };
}

export function prepareThinkingProfileFixture(params: {
  provider: string;
  modelId: string;
  wireModelId?: string;
  catalogCanonicalModelId?: string;
  runtime?: string;
  level: NonNullable<ProviderDefaultThinkingPolicyContext["modelProfileDefaultThinkingLevel"]>;
}): PreparedCandidateModelProfile {
  const profileId = "openclaw/thinking-fixture";
  const resolve = prepareOpenClawModelProfiles(
    {
      schemaVersion: 2,
      profiles: [
        {
          apiVersion: "agentprofiles.io/v2",
          kind: "AgentProfile",
          metadata: { namespace: "openclaw", name: "thinking-fixture" },
          spec: {
            common: { behavior: { chat: { defaults: { reasoning: { level: params.level } } } } },
          },
        },
      ],
      bindings: [],
    },
    { fallbackProfileId: profileId },
  );
  return {
    modelProfile: resolve({
      providerId: params.provider,
      canonicalModelId: params.modelId,
      wireModelId: params.wireModelId,
      runtime: params.runtime ?? "embedded",
      task: "chat",
    }),
    catalogCanonicalModelId: params.catalogCanonicalModelId,
    policy: undefined,
  };
}
