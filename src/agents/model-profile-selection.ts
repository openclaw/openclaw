import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { AgentProfilesError } from "agentprofiles";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveSessionPinnedHarnessId } from "../sessions/agent-harness-session-key.js";
import { readAgentConfigEntry } from "./agent-scope-config.js";
import { resolveModelSizeClass, type ModelSizeSource } from "./model-profile-size.js";
import type {
  ModelProfileSelection,
  PreparedCandidateModelProfile,
  ProviderModelProfilePolicy,
} from "./model-profile.types.js";
import { resolveBuiltInModelProfile } from "./model-profiles/built-in.js";

/** Keep both scopes so agent auto masks a named default and origins remain accurate. */
export function resolveModelProfileSelection(
  config: OpenClawConfig | undefined,
  agentId?: string,
): ModelProfileSelection | undefined {
  const agent = config && agentId ? readAgentConfigEntry(config, agentId)?.modelProfile : undefined;
  const defaults = config?.agents?.defaults?.modelProfile;
  return agent === undefined && defaults === undefined
    ? undefined
    : Object.freeze({ agent, defaults });
}

/** Prepare only selected model facts; the caller owns discovery, routing, and native deferral. */
export function prepareCandidateModelProfile(params: {
  config?: OpenClawConfig;
  agentId?: string;
  provider: string;
  modelId: string;
  wireModelId?: string;
  selectedModel?: ModelSizeSource;
  modelParams?: Readonly<Record<string, unknown>>;
  runtime: string;
  policy?: ProviderModelProfilePolicy;
  previous?: PreparedCandidateModelProfile;
}): PreparedCandidateModelProfile {
  const runtime = params.runtime === "openclaw" ? "embedded" : params.runtime;
  const modelSizeClass = resolveModelSizeClass(runtime, params.selectedModel);
  const catalogCanonicalModelId = readStringValue(params.modelParams?.canonicalModelId);
  const selection = resolveModelProfileSelection(params.config, params.agentId);
  const previous = params.previous;
  const context = previous?.modelProfile.resolved.context;
  if (
    previous &&
    context?.providerId === params.provider &&
    context.canonicalModelId === params.modelId &&
    context.wireModelId === params.wireModelId &&
    context.modelSizeClass === modelSizeClass &&
    context.runtime === runtime &&
    previous.catalogCanonicalModelId === catalogCanonicalModelId &&
    previous.selection?.agent === selection?.agent &&
    previous.selection?.defaults === selection?.defaults &&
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
        ...(modelSizeClass ? { modelSizeClass } : {}),
        catalogCanonicalModelId,
        runtime,
        task: "chat",
      },
      selection,
      params.policy,
    ),
    ...(selection ? { selection } : {}),
    ...(catalogCanonicalModelId !== undefined ? { catalogCanonicalModelId } : {}),
    policy: params.policy
      ? Object.freeze({
          resolveModelProfileClasses: params.policy.resolveModelProfileClasses,
          prepareModelProfileExtraParams: params.policy.prepareModelProfileExtraParams,
        })
      : undefined,
  });
}

export function prepareProvisionalModelProfile(
  params: Parameters<typeof prepareCandidateModelProfile>[0] & {
    sessionEntry?: Parameters<typeof resolveSessionPinnedHarnessId>[0];
  },
): PreparedCandidateModelProfile | undefined {
  if (resolveSessionPinnedHarnessId(params.sessionEntry)) {
    return undefined;
  }
  try {
    return prepareCandidateModelProfile(params);
  } catch (error) {
    if (
      error instanceof AgentProfilesError &&
      error.message === "Explicit profile does not apply"
    ) {
      return undefined;
    }
    throw error;
  }
}
