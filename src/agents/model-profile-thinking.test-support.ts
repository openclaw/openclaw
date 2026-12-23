import { prepareThinkingPolicy } from "../auto-reply/thinking.js";
import { restoreProfileDefaultBindings } from "../plugins/provider-manifest-defaults.js";
import type { ProviderDefaultThinkingPolicyContext } from "../plugins/provider-thinking.types.js";
import type { resolveAttemptThinkLevel } from "./embedded-agent-runner/run/runtime-resolution.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { prepareOpenClawModelProfiles } from "./model-profile.js";
import type { PreparedCandidateModelProfile } from "./model-profile.types.js";

type ThinkingAttemptParams = Parameters<typeof resolveAttemptThinkLevel>[0];

export function prepareThinkingAttemptFixture(
  params: Omit<ThinkingAttemptParams, "policy" | "rotated" | "modelSelectionChangedByHook">,
): ThinkingAttemptParams {
  const { provider, modelId, model, agentRuntime, preparedModelProfile } = params;
  return {
    ...params,
    rotated: false,
    modelSelectionChangedByHook: false,
    policy: prepareThinkingPolicy({
      provider,
      model: modelId,
      agentRuntime,
      preparedModelProfile,
      catalogResolver: () => ({ ...model, id: model.id ?? modelId, provider }),
    }),
  };
}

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
