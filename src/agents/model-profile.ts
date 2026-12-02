import {
  type AgentProfileV2Context,
  type AgentProfileV2Origin,
  type AgentProfileV2ResolutionOptions,
  type AgentProfileV2Requirements,
  parseAgentProfileV2Yaml,
  prepareAgentProfileRegistryV2,
  resolveAgentProfileV2,
} from "agentprofiles";
import { z } from "zod";
import { BASE_MODEL_PROFILE_YAML } from "./model-profiles/base.generated.js";

const OPENCLAW_OWNER = "openclaw.ai";
const BASE_PROFILE_ID = "openclaw/base";

const toolSearchDefaultsSchema = z.strictObject({
  enabled: z.boolean(),
  mode: z.enum(["tools", "directory"]),
  searchDefaultLimit: z.number().int().positive(),
  maxSearchLimit: z.number().int().positive(),
});

const ownerSettingsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  embedded: z.strictObject({
    chat: z.strictObject({
      defaults: z.strictObject({
        tools: z.strictObject({
          toolSearch: toolSearchDefaultsSchema.partial().optional(),
        }),
      }),
    }),
  }),
});

export type ModelProfileToolSearchDefaults = z.infer<typeof toolSearchDefaultsSchema>;

type ToolSearchProjection = Readonly<{
  defaults: Readonly<Partial<ModelProfileToolSearchDefaults>>;
  origins: Readonly<Partial<Record<keyof ModelProfileToolSearchDefaults, AgentProfileV2Origin>>>;
}>;

function resolveExplicitProfile(
  agent: string | undefined,
  defaults: string | undefined,
): AgentProfileV2ResolutionOptions["explicit"] {
  const profileId = agent ?? defaults;
  if (profileId === undefined || profileId === "auto") {
    return;
  }
  return { profileId, source: agent !== undefined ? "agent-explicit" : "defaults-explicit" };
}

/** Validate owner settings once and enforce requirements on the selected profile. */
export function prepareOpenClawModelProfiles(
  registry: unknown,
  options: {
    fallbackProfileId: string;
    baseProfileIds?: readonly string[];
    packIdentities?: Readonly<Record<string, string>>;
  },
) {
  const { fallbackProfileId, packIdentities } = options;
  const baseProfileIds = options.baseProfileIds && [...options.baseProfileIds];
  const prepared = prepareAgentProfileRegistryV2(registry, { packIdentities });
  const ownerToolSearchDefaults = new Map<
    string,
    Readonly<Partial<ModelProfileToolSearchDefaults>>
  >();
  for (const [profileId, profile] of Object.entries(prepared.data.profiles)) {
    const section = profile.spec[OPENCLAW_OWNER];
    if (section === undefined) {
      continue;
    }
    const settings = ownerSettingsSchema.safeParse(section);
    if (!settings.success) {
      throw new Error(
        "Invalid " + OPENCLAW_OWNER + " settings in model profile " + profileId + ".",
      );
    }
    const toolSearch = settings.data.embedded.chat.defaults.tools.toolSearch;
    if (toolSearch !== undefined) {
      ownerToolSearchDefaults.set(profileId, Object.freeze(toolSearch));
    }
  }

  return function resolveOpenClawModelProfile(
    context: AgentProfileV2Context & { runtime: "embedded"; task: "chat" },
    selection?: {
      agent?: string;
      defaults?: string;
      supportsRequirements?: (requirements: AgentProfileV2Requirements) => boolean;
    },
  ) {
    const resolved = resolveAgentProfileV2(prepared, context, {
      fallbackProfileId,
      baseProfileIds,
      explicit: resolveExplicitProfile(selection?.agent, selection?.defaults),
    });

    for (const owner of resolved.requiredOwners) {
      if (owner.namespace !== OPENCLAW_OWNER || owner.schemaVersion !== 1) {
        throw new Error(
          "Model profile " +
            resolved.profileId +
            " requires unsupported owner " +
            owner.namespace +
            " schema version " +
            owner.schemaVersion +
            ".",
        );
      }
    }

    // Only the selected route can attest to portable task requirements.
    const requirements = resolved.common?.behavior?.chat?.requirements;
    if (requirements !== undefined && selection?.supportsRequirements?.(requirements) !== true) {
      throw new Error(
        "The selected route does not satisfy model profile " +
          resolved.profileId +
          " requirements.",
      );
    }

    const defaults: Partial<ModelProfileToolSearchDefaults> = {};
    const origins: Partial<Record<keyof ModelProfileToolSearchDefaults, AgentProfileV2Origin>> = {};
    for (const owner of resolved.ownerSections) {
      if (owner.namespace !== OPENCLAW_OWNER) {
        continue;
      }
      const toolSearch = ownerToolSearchDefaults.get(owner.profileId);
      if (toolSearch === undefined) {
        continue;
      }
      Object.assign(defaults, toolSearch);
      for (const key of Object.keys(toolSearch) as (keyof ModelProfileToolSearchDefaults)[]) {
        origins[key] = owner.origin;
      }
    }
    const toolSearch: ToolSearchProjection = {
      defaults: Object.freeze(defaults),
      origins: Object.freeze(origins),
    };
    return { resolved, toolSearch: Object.freeze(toolSearch) };
  };
}

export const resolveBuiltInModelProfile = prepareOpenClawModelProfiles(
  { schemaVersion: 2, profiles: [parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML)], bindings: [] },
  {
    fallbackProfileId: BASE_PROFILE_ID,
    baseProfileIds: [BASE_PROFILE_ID],
    packIdentities: { [BASE_PROFILE_ID]: "openclaw/built-in" },
  },
);

const builtInBase = resolveBuiltInModelProfile({ runtime: "embedded", task: "chat" });

/** Shared defaults for callers that resolve Tool Search without a selected model. */
export const BASE_TOOL_SEARCH_DEFAULTS = Object.freeze(
  toolSearchDefaultsSchema.parse(builtInBase.toolSearch.defaults),
);
