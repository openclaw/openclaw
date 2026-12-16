import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import type {
  PreparedCandidateModelProfile,
  ProviderModelProfilePolicy,
} from "./model-profile.types.js";
import { resolveBuiltInModelProfile } from "./model-profiles/built-in.js";

/** Prepare only selected model facts; the caller owns discovery, routing, and native deferral. */
export function prepareCandidateModelProfile(params: {
  provider: string;
  modelId: string;
  wireModelId?: string;
  modelParams?: Readonly<Record<string, unknown>>;
  runtime: string;
  policy?: ProviderModelProfilePolicy;
  previous?: PreparedCandidateModelProfile;
}): PreparedCandidateModelProfile {
  const runtime = params.runtime === "openclaw" ? "embedded" : params.runtime;
  const catalogCanonicalModelId = readStringValue(params.modelParams?.canonicalModelId);
  const previous = params.previous;
  const context = previous?.modelProfile.resolved.context;
  if (
    previous &&
    context?.providerId === params.provider &&
    context.canonicalModelId === params.modelId &&
    context.wireModelId === params.wireModelId &&
    context.runtime === runtime &&
    previous.catalogCanonicalModelId === catalogCanonicalModelId &&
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
        catalogCanonicalModelId,
        runtime,
        task: "chat",
      },
      undefined,
      params.policy,
    ),
    ...(catalogCanonicalModelId !== undefined ? { catalogCanonicalModelId } : {}),
    policy: params.policy
      ? Object.freeze({
          resolveModelProfileClasses: params.policy.resolveModelProfileClasses,
          prepareModelProfileExtraParams: params.policy.prepareModelProfileExtraParams,
        })
      : undefined,
  });
}
