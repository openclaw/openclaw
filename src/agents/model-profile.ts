import {
  type AgentProfileV2Context,
  type AgentProfileV2Origin,
  type AgentProfileV2ResolutionOptions,
  type AgentProfileV2Requirements,
  prepareAgentProfileRegistryV2,
  resolveAgentProfileV2,
} from "agentprofiles";
import { z } from "zod";

const PROFILE_OWNER_NAMESPACE = "openclaw.ai";

export const toolSearchDefaultsSchema = z.strictObject({
  enabled: z.boolean(),
  mode: z.enum(["tools", "directory"]),
  searchDefaultLimit: z.number().int().positive(),
  maxSearchLimit: z.number().int().positive(),
});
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
    return undefined;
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
      if (owner.namespace !== PROFILE_OWNER_NAMESPACE || owner.schemaVersion !== 1) {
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
    return { resolved, toolSearch: Object.freeze(toolSearch) };
  };
}
