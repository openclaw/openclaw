import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import {
  AgentProfilesError,
  type AgentProfileV2Origin,
  type AgentProfileV2OwnerSection,
  type AgentProfileV2ResolutionOptions,
  type AgentProfileV2Requirements,
  type AgentProfileV2Task,
  prepareAgentProfileRegistryV2,
  resolveAgentProfileV2,
} from "agentprofiles";
import { z } from "zod";
import type { CodeModeConfig } from "./code-mode-config.types.js";
import { recordModelFallbackStop } from "./model-fallback-stop.js";
import type {
  EmbeddedModelProfile,
  ModelProfileContext,
  ModelProfileSelection,
  ModelProfileToolSearchDefaults,
  ModelProfileWorkspaceContext,
  NonChatOrMixedContext,
  PreparedModelProfile,
  PreparedTaskModelProfile,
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
  catalog: z.literal("compact").optional(),
  toolSearch: profileToolSearchDefaultsSchema.optional(),
  compactToolSearch: toolSearchDefaultsSchema.optional(),
  codeMode: profileCodeModeDefaultsSchema.optional(),
});

const workspaceLimit = z.number().int().positive();
const workspaceContextSchema = z
  .strictObject({
    totalMaxChars: workspaceLimit,
    files: z
      .strictObject({
        "AGENTS.md": workspaceLimit,
        "SOUL.md": workspaceLimit,
        "IDENTITY.md": workspaceLimit,
        "USER.md": workspaceLimit,
      })
      .readonly(),
  })
  .readonly() satisfies z.ZodType<ModelProfileWorkspaceContext>;

const ownerChatDefaultsSchema = z
  .strictObject({
    tools: ownerToolsSchema.optional(),
    editor: z.enum(["apply_patch", "edit_write"]).optional(),
    workspaceContext: workspaceContextSchema.optional(),
  })
  .refine(({ tools, editor }) => tools !== undefined || editor !== undefined);
const ownerSettingsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  embedded: z.strictObject({
    chat: z.strictObject({
      defaults: ownerChatDefaultsSchema,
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
    explicitProfileIds?: readonly string[];
    packIdentities?: Readonly<Record<string, string>>;
  },
) {
  const { fallbackProfileId, packIdentities } = options;
  const baseProfileIds = options.baseProfileIds && [...options.baseProfileIds];
  const explicitProfileIds = options.explicitProfileIds && new Set(options.explicitProfileIds);
  const prepared = prepareAgentProfileRegistryV2(registry, { packIdentities });
  const ownerDefaults = new Map<string, z.infer<typeof ownerChatDefaultsSchema>>();
  for (const [profileId, profile] of Object.entries(prepared.data.profiles)) {
    const section = profile.spec[PROFILE_OWNER_NAMESPACE];
    if (section === undefined) {
      continue;
    }
    const settings = ownerSettingsSchema.safeParse(section);
    if (
      !settings.success ||
      (settings.data.embedded.chat.defaults.tools?.compactToolSearch &&
        profileId !== fallbackProfileId)
    ) {
      throw new Error(
        "Invalid " + PROFILE_OWNER_NAMESPACE + " settings in model profile " + profileId + ".",
      );
    }
    ownerDefaults.set(profileId, settings.data.embedded.chat.defaults);
  }

  function resolveSelection(context: ModelProfileContext, selection?: ProfileSelection) {
    const resolution = { fallbackProfileId, baseProfileIds };
    const explicit = resolveExplicitProfile(selection?.agent, selection?.defaults);
    if (explicit && explicitProfileIds && !explicitProfileIds.has(explicit.profileId)) {
      throw new AgentProfilesError("Unknown profile: " + explicit.profileId);
    }
    try {
      return resolveAgentProfileV2(prepared, context, { ...resolution, explicit });
    } catch (error) {
      const [reason] = error instanceof AgentProfilesError ? error.issues : [];
      if (explicit?.source !== "defaults-explicit" || !reason?.endsWith(":mismatch:runtime")) {
        throw error;
      }
      const automatic = resolveAgentProfileV2(prepared, context, resolution);
      const skipped = Object.freeze({ profileId: explicit.profileId, reason });
      return Object.freeze({
        ...automatic,
        diagnostics: Object.freeze([skipped, ...automatic.diagnostics]),
      });
    }
  }

  function resolveTask(context: ModelProfileContext, selection?: ProfileSelection) {
    const resolved = resolveSelection(context, selection);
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

    const toolSearch = projectToolDefaults<ModelProfileToolSearchDefaults>(
      resolved.ownerSections,
      (id) => ownerDefaults.get(id)?.tools?.toolSearch,
    );
    const codeMode = projectToolDefaults<CodeModeConfig>(
      resolved.ownerSections,
      (id) => ownerDefaults.get(id)?.tools?.codeMode,
    );
    let editor: PreparedModelProfile["editor"];
    let toolCatalog: PreparedModelProfile["toolCatalog"];
    let workspaceContext: PreparedModelProfile["workspaceContext"];
    for (const owner of resolved.ownerSections) {
      if (owner.namespace !== PROFILE_OWNER_NAMESPACE) {
        continue;
      }
      // Unlike per-field tool limits, a workspace budget is a single coupled preset.
      const defaults = ownerDefaults.get(owner.profileId);
      if (defaults?.tools?.catalog) {
        toolCatalog = Object.freeze({ mode: defaults.tools.catalog, origin: owner.origin });
      }
      if (defaults?.editor) {
        editor = Object.freeze({ preference: defaults.editor, origin: owner.origin });
      }
      if (defaults?.workspaceContext) {
        workspaceContext = Object.freeze({
          defaults: defaults.workspaceContext,
          origin: owner.origin,
        });
      }
    }
    return Object.freeze({
      resolved,
      toolSearch,
      codeMode,
      ...(editor ? { editor } : {}),
      ...(toolCatalog ? { toolCatalog } : {}),
      ...(workspaceContext ? { workspaceContext } : {}),
    });
  }

  function resolveOpenClawModelProfile<Task extends AgentProfileV2Task>(
    context: NonChatOrMixedContext<Task>,
    selection?: ProfileSelection,
  ): PreparedTaskModelProfile<Task>;
  function resolveOpenClawModelProfile(
    context: ModelProfileContext<"chat"> & { runtime: "embedded" },
    selection?: ProfileSelection,
  ): EmbeddedModelProfile;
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

  return Object.assign(resolveOpenClawModelProfile, { prepared });
}
