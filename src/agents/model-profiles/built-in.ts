import type { AgentProfileV2Task } from "agentprofiles";
import type {
  EmbeddedModelProfile,
  ModelProfileContext,
  NonChatOrMixedContext,
  PreparedModelProfile,
  PreparedTaskModelProfile,
  ProviderModelProfilePolicy,
} from "../model-profile.types.js";
import { resolveModelProfileClasses } from "../model-selection-profile-classes.js";
import {
  profilesWithReasoningDefault,
  resolvePreparedBuiltInProfile,
} from "./built-in-registry.js";

export function hasBuiltInReasoningDefault(provider: string, runtime: string): boolean {
  return profilesWithReasoningDefault.some((ancestry) =>
    ancestry.every(
      (profile) =>
        (profile.appliesTo?.providers?.includes(provider) ?? true) &&
        (profile.appliesTo?.runtimes?.includes(runtime) ?? true),
    ),
  );
}

type BuiltInContext = ModelProfileContext<"chat"> & {
  catalogCanonicalModelId?: string;
};
type BuiltInSelection = Parameters<typeof resolvePreparedBuiltInProfile>[1];

export function resolveBuiltInModelProfile<Task extends AgentProfileV2Task>(
  context: NonChatOrMixedContext<Task>,
  selection?: BuiltInSelection,
): PreparedTaskModelProfile<Task>;
export function resolveBuiltInModelProfile(
  context: BuiltInContext & { runtime: "embedded" },
  selection?: BuiltInSelection,
  policy?: ProviderModelProfilePolicy,
): EmbeddedModelProfile;
export function resolveBuiltInModelProfile(
  context: BuiltInContext,
  selection?: BuiltInSelection,
  policy?: ProviderModelProfilePolicy,
): PreparedModelProfile;
export function resolveBuiltInModelProfile(
  context: BuiltInContext | ModelProfileContext<Exclude<AgentProfileV2Task, "chat">>,
  selection?: BuiltInSelection,
  policy?: ProviderModelProfilePolicy,
): PreparedTaskModelProfile<AgentProfileV2Task> {
  if (context.task !== "chat") {
    return resolvePreparedBuiltInProfile(context, selection);
  }
  const { catalogCanonicalModelId, ...route } = context;
  const shared = {
    ...route,
    classes: resolveModelProfileClasses(route.canonicalModelId, route.classes),
  };
  const classes = policy?.resolveModelProfileClasses?.({
    provider: context.providerId ?? "",
    modelId: context.canonicalModelId ?? "",
    ...(catalogCanonicalModelId !== undefined ? { catalogCanonicalModelId } : {}),
    runtime: context.runtime,
    task: "chat",
    classes: shared.classes ?? [],
  });
  return resolvePreparedBuiltInProfile(
    classes === undefined ? shared : { ...shared, classes },
    selection,
  );
}

const builtInBase = resolveBuiltInModelProfile({ runtime: "embedded", task: "chat" });

export const BASE_CODE_MODE_PROFILE = builtInBase.codeMode;
export const BASE_TOOL_SEARCH_PROFILE = builtInBase.toolSearch;
