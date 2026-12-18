import { restoreProfileDefaultBindings } from "../plugins/provider-manifest-defaults.js";
import type { ProviderDefaultThinkingPolicyContext } from "../plugins/provider-thinking.types.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { prepareOpenClawModelProfiles } from "./model-profile.js";
import type { PreparedCandidateModelProfile } from "./model-profile.types.js";

export function prepareProfileOwnedThinkingRow(
  overrides: Partial<ModelCatalogEntry> = {},
): ModelCatalogEntry {
  const source = {
    profileId: "fixture/catalog-default",
    pluginId: "fixture",
    providerCatalogEntry: "catalog.ts",
    provider: "fixture",
    model: "model",
    defaultThinkingLevel: "medium",
  } as const;
  const compat = { defaultThinkingLevel: source.defaultThinkingLevel };
  // Use the worker handoff so unrelated providers keep their real generated defaults.
  restoreProfileDefaultBindings([source], [{ target: compat, sourceIndex: 0 }]);
  return {
    id: source.model,
    reasoning: true,
    compat,
    provider: source.provider,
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
