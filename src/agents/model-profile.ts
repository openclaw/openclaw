import {
  AgentProfilesError,
  type AgentProfileV2Context,
  type AgentProfileV2Origin,
  type AgentProfileV2OwnerSection,
  type AgentProfileV2ResolutionOptions,
  type AgentProfileV2Requirements,
  prepareAgentProfileRegistryV2,
  resolveAgentProfileV2,
} from "agentprofiles";
import { z } from "zod";
import type { CodeModeConfig } from "./code-mode-config.types.js";
import { recordModelFallbackStop } from "./model-fallback-stop.js";
import type {
  EmbeddedModelProfile,
  ModelProfileToolSearchDefaults,
  PreparedModelProfile,
  ToolDefaultsProjection,
} from "./model-profile.types.js";

const PROFILE_OWNER_NAMESPACE = "openclaw.ai";

const toolSearchDefaultsSchema = z.strictObject({
  enabled: z.boolean(),
  mode: z.enum(["tools", "directory"]),
  searchDefaultLimit: z.number().int().positive(),
  maxSearchLimit: z.number().int().positive(),
}) satisfies z.ZodType<ModelProfileToolSearchDefaults>;
const codeModeDefaultsSchema = z.strictObject({
  enabled: z.union([z.boolean(), z.literal("auto")]),
  executor: z.enum(["node", "quickjs"]),
  mode: z.literal("only"),
  timeoutMs: z.number().int().positive(),
  memoryLimitBytes: z.number().int().positive(),
  maxOutputBytes: z.number().int().positive(),
  maxSnapshotBytes: z.number().int().positive(),
  maxPendingToolCalls: z.number().int().positive(),
  snapshotTtlSeconds: z.number().int().positive(),
  searchDefaultLimit: z.number().int().positive(),
  maxSearchLimit: z.number().int().positive(),
}) satisfies z.ZodType<CodeModeConfig>;

export const profileToolSearchDefaultsSchema = toolSearchDefaultsSchema.partial();
export const profileCodeModeDefaultsSchema = codeModeDefaultsSchema.partial();
const ownerToolsSchema = z.strictObject({
  toolSearch: profileToolSearchDefaultsSchema.optional(),
  codeMode: profileCodeModeDefaultsSchema.optional(),
});

const ownerSettingsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  embedded: z.strictObject({
    chat: z.strictObject({
      defaults: z.strictObject({ tools: ownerToolsSchema }),
    }),
  }),
});

function projectToolDefaults<T extends object>(
  owners: readonly AgentProfileV2OwnerSection[],
  read: (profileId: string) => Partial<T> | undefined,
): ToolDefaultsProjection<T> {
  const defaults: Partial<T> = {};
  const origins: Partial<Record<keyof T, AgentProfileV2Origin>> = {};
  for (const owner of owners) {
    if (owner.namespace !== PROFILE_OWNER_NAMESPACE) {
      continue;
    }
    const fields = read(owner.profileId);
    if (!fields) {
      continue;
    }
    for (const key in fields) {
      if (Object.hasOwn(fields, key)) {
        defaults[key] = fields[key];
        origins[key] = owner.origin;
      }
    }
  }
  return Object.freeze({ defaults: Object.freeze(defaults), origins: Object.freeze(origins) });
}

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
  const ownerTools = new Map<string, z.infer<typeof ownerToolsSchema>>();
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
    ownerTools.set(profileId, settings.data.embedded.chat.defaults.tools);
  }

  function resolveOpenClawModelProfile(
    context: ChatProfileContext & { runtime: "embedded" },
    selection?: ProfileSelection,
  ): EmbeddedModelProfile;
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

    const toolSearch = projectToolDefaults<ModelProfileToolSearchDefaults>(
      resolved.ownerSections,
      (id) => ownerTools.get(id)?.toolSearch,
    );
    const codeMode = projectToolDefaults<CodeModeConfig>(
      resolved.ownerSections,
      (id) => ownerTools.get(id)?.codeMode,
    );
    return Object.freeze({ resolved, toolSearch, codeMode });
  }

  return resolveOpenClawModelProfile;
}
