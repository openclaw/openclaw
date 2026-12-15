import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import {
  type AgentProfileV2Origin,
  type AgentProfileV2ResolutionOptions,
  type AgentProfileV2Requirements,
  type AgentProfileV2Task,
  prepareAgentProfileRegistryV2,
  resolveAgentProfileV2,
} from "agentprofiles";
import { z } from "zod";
import { recordModelFallbackStop } from "./model-fallback-stop.js";
import type {
  ModelProfileContext,
  ModelProfileSelection,
  ModelProfileToolSearchDefaults,
  NonChatOrMixedContext,
  PreparedModelProfile,
  PreparedTaskModelProfile,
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

type ProfileSelection = ModelProfileSelection & {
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

  function resolveTask(context: ModelProfileContext, selection?: ProfileSelection) {
    const resolved = resolveAgentProfileV2(prepared, context, {
      fallbackProfileId,
      baseProfileIds,
      explicit: resolveExplicitProfile(selection?.agent, selection?.defaults),
    });
    const { task } = context;
    const embeddedChat = task === "chat" && context.runtime === "embedded";
    for (const owner of resolved.requiredOwners) {
      if (
        owner.namespace !== PROFILE_OWNER_NAMESPACE ||
        owner.schemaVersion !== 1 ||
        !embeddedChat
      ) {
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

    const behaviorKey = task === "speech-synthesis" ? "synthesis" : task;
    const behavior = resolved.common?.behavior?.[behaviorKey];
    const requirements = behavior?.requirements;
    if (requirements !== undefined && selection?.supportsRequirements?.(requirements) !== true) {
      throw new Error(
        "The selected route does not satisfy model profile " +
          resolved.profileId +
          " requirements.",
      );
    }

    if (task !== "chat") {
      const prefix = `/behavior/${behaviorKey}/`;
      const origins = Object.fromEntries(
        Object.entries(resolved.origins).filter(([path]) => path.startsWith(prefix)),
      );
      return Object.freeze({
        task,
        behavior,
        profileId: resolved.profileId,
        context: resolved.context,
        selection: resolved.selection,
        ancestry: resolved.ancestry,
        origins: Object.freeze(origins),
        diagnostics: resolved.diagnostics,
      });
    }
    if (!embeddedChat) {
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

  function resolveOpenClawModelProfile<Task extends AgentProfileV2Task>(
    context: NonChatOrMixedContext<Task>,
    selection?: ProfileSelection,
  ): PreparedTaskModelProfile<Task>;
  function resolveOpenClawModelProfile(
    context: ModelProfileContext<"chat"> & { runtime: "embedded" },
    selection?: ProfileSelection,
  ): PreparedModelProfile & { toolSearch: ToolSearchProjection };
  function resolveOpenClawModelProfile(
    context: ModelProfileContext<"chat">,
    selection?: ProfileSelection,
  ): PreparedModelProfile;
  function resolveOpenClawModelProfile(context: ModelProfileContext, selection?: ProfileSelection) {
    try {
      return resolveTask(context, selection);
    } catch (cause) {
      const error = toErrorObject(cause, "Model profile resolution failed.");
      recordModelFallbackStop(error);
      throw error;
    }
  }

  return resolveOpenClawModelProfile;
}
