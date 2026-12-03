import type { ProviderModelProfilePolicy } from "../plugins/provider-model-profiles.js";
import type { PreparedModelProfile } from "./model-profile.js";
import { resolveBuiltInModelProfile } from "./model-profiles/built-in.js";

export type PreparedCandidateModelProfile = Readonly<{
  modelProfile: PreparedModelProfile;
  policy: ProviderModelProfilePolicy | undefined;
}>;

/** Prepare only selected model facts; the caller owns discovery, routing, and native deferral. */
export function prepareCandidateModelProfile(params: {
  provider: string;
  modelId: string;
  wireModelId?: string;
  runtime: string;
  policy?: ProviderModelProfilePolicy;
  previous?: PreparedCandidateModelProfile;
}): PreparedCandidateModelProfile {
  const runtime = params.runtime === "openclaw" ? "embedded" : params.runtime;
  const previous = params.previous;
  const context = previous?.modelProfile.resolved.context;
  if (
    previous &&
    context?.providerId === params.provider &&
    context.canonicalModelId === params.modelId &&
    context.wireModelId === params.wireModelId &&
    context.runtime === runtime &&
    previous.policy?.resolveModelProfileClasses === params.policy?.resolveModelProfileClasses &&
    previous.policy?.prepareModelProfileExtraParams ===
      params.policy?.prepareModelProfileExtraParams
  ) {
    return previous;
  }
  return Object.freeze({
    modelProfile: resolveBuiltInModelProfile(
      {
        providerId: params.provider,
        canonicalModelId: params.modelId,
        wireModelId: params.wireModelId,
        runtime,
        task: "chat",
      },
      undefined,
      params.policy,
    ),
    policy: params.policy
      ? Object.freeze({
          resolveModelProfileClasses: params.policy.resolveModelProfileClasses,
          prepareModelProfileExtraParams: params.policy.prepareModelProfileExtraParams,
        })
      : undefined,
  });
}
