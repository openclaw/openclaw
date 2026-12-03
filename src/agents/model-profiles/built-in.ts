import { parseAgentProfileV2Yaml } from "agentprofiles";
import { isGpt5ModelId } from "../gpt5-prompt-overlay.js";
import {
  prepareOpenClawModelProfiles,
  toolSearchDefaultsSchema,
  type PreparedModelProfile,
} from "../model-profile.js";
import { BASE_MODEL_PROFILE_YAML } from "./base.generated.js";
import { GPT5_MODEL_PROFILE } from "./gpt-5.generated.js";

const BASE_PROFILE_ID = "openclaw/base";

const GPT5_PROMPT_CLASS = "openclaw:gpt-5-prompt";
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
  // Preserve the established any-provider, trimmed model-name predicate. Canonical
  // bindings consume this host fact without inventing prefix or provider precedence.
  return resolvePreparedBuiltInProfile(
    isGpt5ModelId(context.canonicalModelId)
      ? { ...context, classes: [...(context.classes ?? []), GPT5_PROMPT_CLASS] }
      : context,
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
