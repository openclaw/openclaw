import {
  AgentProfilesError,
  type AgentProfileV2Context,
  type AgentProfileV2Origin,
  type AgentProfileV2ResolutionOptions,
  type AgentProfileV2Requirements,
  prepareAgentProfileRegistryV2,
  resolveAgentProfileV2,
} from "agentprofiles";
import { z } from "zod";
import { recordModelFallbackStop } from "./model-fallback-stop.js";
import type {
  ModelProfileToolSearchDefaults,
  PreparedModelProfile,
  ToolSearchProjection,
} from "./model-profile.types.js";

const PROFILE_OWNER_NAMESPACE = "openclaw.ai";

export const toolSearchDefaultsSchema = z.strictObject({
  enabled: z.boolean(),
  mode: z.enum(["tools", "directory"]),
  searchDefaultLimit: z.number().int().positive(),
  maxSearchLimit: z.number().int().positive(),
}) satisfies z.ZodType<ModelProfileToolSearchDefaults>;
const toolSearchDefaultKeys = toolSearchDefaultsSchema.keyof().options;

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

type ChatProfileContext = AgentProfileV2Context & { runtime: string; task: "chat" };
type ProfileSelection = {
  agent?: string;
  defaults?: string;
  supportsRequirements?: (requirements: AgentProfileV2Requirements) => boolean;
};
function resolveExplicitProfile(
  agent: string | undefined,
  defaults: string | undefined,
): AgentProfileV2ResolutionOptions["explicit"] {
  const profileId = agent ?? defaults;
  if (profileId === undefined || profileId === "auto") {
    return undefined;
  }
  return { profileId, source: agent !== undefined ? "agent-explicit" : "defaults-explicit" };
}

function profileRequirementError(message: string): Error {
  const error = new Error(message);
  recordModelFallbackStop(error);
  return error;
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
    const section = profile.spec[PROFILE_OWNER_NAMESPACE];
    if (section === undefined) {
      continue;
    }
    const settings = ownerSettingsSchema.safeParse(section);
    if (!settings.success) {
      throw new Error(
        "Invalid " + PROFILE_OWNER_NAMESPACE + " settings in model profile " + profileId + ".",
      );
    }
    const toolSearch = settings.data.embedded.chat.defaults.tools.toolSearch;
    if (toolSearch !== undefined) {
      ownerToolSearchDefaults.set(profileId, Object.freeze(toolSearch));
    }
  }

  function resolveOpenClawModelProfile(
    context: ChatProfileContext & { runtime: "embedded" },
    selection?: ProfileSelection,
  ): PreparedModelProfile & { toolSearch: ToolSearchProjection };
  function resolveOpenClawModelProfile(
    context: ChatProfileContext,
    selection?: ProfileSelection,
  ): PreparedModelProfile;
  function resolveOpenClawModelProfile(
    context: ChatProfileContext,
    selection?: ProfileSelection,
  ): PreparedModelProfile {
    let resolved: ReturnType<typeof resolveAgentProfileV2>;
    try {
      resolved = resolveAgentProfileV2(prepared, context, {
        fallbackProfileId,
        baseProfileIds,
        explicit: resolveExplicitProfile(selection?.agent, selection?.defaults),
      });
    } catch (error) {
      // A profile rejection cannot be repaired by trying a different model.
      // Keep the canonical error identity through the existing fallback boundary.
      if (error instanceof AgentProfilesError) {
        recordModelFallbackStop(error);
      }
      throw error;
    }

    for (const owner of resolved.requiredOwners) {
      // Optional embedded settings can travel with a portable profile. Requiring
      // that owner still requires a consumer that implements its settings.
      if (
        owner.namespace !== PROFILE_OWNER_NAMESPACE ||
        owner.schemaVersion !== 1 ||
        context.runtime !== "embedded"
      ) {
        throw profileRequirementError(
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
      throw profileRequirementError(
        "The selected route does not satisfy model profile " +
          resolved.profileId +
          " requirements.",
      );
    }

    if (context.runtime !== "embedded") {
      return Object.freeze({ resolved });
    }

    const defaults: Partial<ModelProfileToolSearchDefaults> = {};
    const origins: Partial<Record<keyof ModelProfileToolSearchDefaults, AgentProfileV2Origin>> = {};
    for (const owner of resolved.ownerSections) {
      if (owner.namespace !== PROFILE_OWNER_NAMESPACE) {
        continue;
      }
      const toolSearch = ownerToolSearchDefaults.get(owner.profileId);
      if (toolSearch === undefined) {
        continue;
      }
      Object.assign(defaults, toolSearch);
      for (const key of toolSearchDefaultKeys) {
        if (Object.hasOwn(toolSearch, key)) {
          origins[key] = owner.origin;
        }
      }
    }
    const toolSearch: ToolSearchProjection = {
      defaults: Object.freeze(defaults),
      origins: Object.freeze(origins),
    };
    return Object.freeze({ resolved, toolSearch: Object.freeze(toolSearch) });
  }

  return resolveOpenClawModelProfile;
}
