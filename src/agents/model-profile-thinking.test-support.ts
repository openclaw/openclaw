import type { ProviderDefaultThinkingPolicyContext } from "../plugins/provider-thinking.types.js";
import { prepareOpenClawModelProfiles } from "./model-profile.js";
import type { PreparedCandidateModelProfile } from "./model-profile.types.js";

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
