import { parseAgentProfileV2Yaml } from "agentprofiles";
import { prepareOpenClawModelProfiles, toolSearchDefaultsSchema } from "../model-profile.js";
import { BASE_MODEL_PROFILE_YAML } from "./base.generated.js";

const BASE_PROFILE_ID = "openclaw/base";

export const resolveBuiltInModelProfile = prepareOpenClawModelProfiles(
  { schemaVersion: 2, profiles: [parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML)], bindings: [] },
  {
    fallbackProfileId: BASE_PROFILE_ID,
    baseProfileIds: [BASE_PROFILE_ID],
    packIdentities: { [BASE_PROFILE_ID]: "openclaw/built-in" },
  },
);

const builtInBase = resolveBuiltInModelProfile({ runtime: "embedded", task: "chat" });

/** Embedded tool presentation can use these defaults even when inference is native-owned. */
export const BASE_TOOL_SEARCH_PROFILE = builtInBase.toolSearch;

/** Shared defaults for callers that resolve Tool Search without a selected model. */
export const BASE_TOOL_SEARCH_DEFAULTS = Object.freeze(
  toolSearchDefaultsSchema.parse(builtInBase.toolSearch.defaults),
);
