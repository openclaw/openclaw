import type { SessionActorReducer } from "../config/sessions/session-actor-contract.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { EmbeddedAgentMeta } from "./embedded-agent-runner/result.types.js";
import { resolveSessionModelRef } from "./session-model-ref.js";

export function prepareSessionAccessProgramRepair(params: {
  config: OpenClawConfig;
  agentId?: string;
  entry: SessionEntry | undefined;
  meta: EmbeddedAgentMeta | undefined;
}): SessionActorReducer | undefined {
  const { entry, meta } = params;
  const repair = meta?.cyberAccessProgramRepair;
  if (!entry || !meta || !repair || entry.cyberAccessProgram !== repair.previous) {
    return undefined;
  }
  const model = resolveSessionModelRef(params.config, entry, params.agentId);
  if (model?.provider !== meta.provider || model.model !== meta.model) {
    return undefined;
  }
  return {
    kind: "live-model",
    expected: {
      modelProvider: entry.modelProvider,
      model: entry.model,
      providerOverride: entry.providerOverride,
      modelOverride: entry.modelOverride,
      agentRuntimeOverride: entry.agentRuntimeOverride,
      agentHarnessId: entry.agentHarnessId,
      authProfileOverride: entry.authProfileOverride,
      authProfileOverrideSource: entry.authProfileOverrideSource,
      cyberAccessProgram: repair.previous,
    },
    next: { cyberAccessProgram: repair.program },
  };
}
