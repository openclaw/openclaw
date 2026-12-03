import { parseAgentProfileV2Yaml } from "agentprofiles";
import {
  prepareOpenClawModelProfiles,
  toolSearchDefaultsSchema,
  type PreparedModelProfile,
} from "../model-profile.js";
import {
  GPT5_PROMPT_CLASS,
  resolveModelProfileClasses,
} from "../model-selection-profile-classes.js";
import { BASE_MODEL_PROFILE_YAML } from "./base.generated.js";
import { GPT5_MODEL_PROFILE } from "./gpt-5.generated.js";

const BASE_PROFILE_ID = "openclaw/base";

const resolvePreparedBuiltInProfile = prepareOpenClawModelProfiles(
  {
    schemaVersion: 2,
    profiles: [parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML), GPT5_MODEL_PROFILE],
    bindings: [{ selector: { classId: GPT5_PROMPT_CLASS }, profileId: "openclaw/gpt-5" }],
  },
  {
    fallbackProfileId: BASE_PROFILE_ID,
    baseProfileIds: [BASE_PROFILE_ID],
    packIdentities: {
      [BASE_PROFILE_ID]: "openclaw/built-in",
      "openclaw/gpt-5": "openclaw/built-in",
    },
  },
);

type BuiltInContext = Parameters<typeof resolvePreparedBuiltInProfile>[0];
type BuiltInSelection = Parameters<typeof resolvePreparedBuiltInProfile>[1];
export function resolveBuiltInModelProfile(
  context: BuiltInContext & { runtime: "embedded" },
  selection?: BuiltInSelection,
): PreparedModelProfile & Required<Pick<PreparedModelProfile, "toolSearch">>;
export function resolveBuiltInModelProfile(
  context: BuiltInContext,
  selection?: BuiltInSelection,
): PreparedModelProfile;
export function resolveBuiltInModelProfile(
  context: BuiltInContext,
  selection?: BuiltInSelection,
): PreparedModelProfile {
  return resolvePreparedBuiltInProfile(
    {
      ...context,
      classes: resolveModelProfileClasses(context.canonicalModelId, context.classes),
    },
    selection,
  );
}

const builtInBase = resolveBuiltInModelProfile({ runtime: "embedded", task: "chat" });

/** Embedded tool presentation can use these defaults even when inference is native-owned. */
export const BASE_TOOL_SEARCH_PROFILE = builtInBase.toolSearch;

/** Shared defaults for callers that resolve Tool Search without a selected model. */
export const BASE_TOOL_SEARCH_DEFAULTS = Object.freeze(
  toolSearchDefaultsSchema.parse(builtInBase.toolSearch.defaults),
);
