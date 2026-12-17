import {
  type AgentProfileV2BindingSelector,
  type AgentProfileV2Resource,
  type AgentProfileV2Task,
  parseAgentProfileV2Yaml,
} from "agentprofiles";
import { isGpt5ModelId } from "../gpt5-prompt-overlay.js";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import type {
  EmbeddedModelProfile,
  ModelProfileContext,
  NonChatOrMixedContext,
  PreparedModelProfile,
  PreparedTaskModelProfile,
  ProviderModelProfilePolicy,
} from "../model-profile.types.js";
import { BASE_MODEL_PROFILE_YAML } from "./base.generated.js";
import { GPT5_MODEL_PROFILE } from "./gpt-5.generated.js";
import { PLUGIN_MODEL_PROFILE_BINDINGS } from "./plugin-bindings.generated.js";

export const GPT5_PROMPT_CLASS = "openclaw:gpt-5-prompt";

/** Project the selected model identity into host classes without resolving another model. */
export function resolveModelProfileClasses(
  modelId: string | undefined,
  classes: readonly string[] | undefined,
): readonly string[] | undefined {
  return isGpt5ModelId(modelId) ? [...(classes ?? []), GPT5_PROMPT_CLASS] : classes;
}

type HostBinding = readonly [
  profile: AgentProfileV2Resource,
  selector: AgentProfileV2BindingSelector,
];

const hostBindings: readonly HostBinding[] = [
  [GPT5_MODEL_PROFILE, { classId: GPT5_PROMPT_CLASS }],
  ...PLUGIN_MODEL_PROFILE_BINDINGS,
];

function profileId({ metadata }: AgentProfileV2Resource) {
  return `${metadata.namespace}/${metadata.name}`;
}

const baseProfile = parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML);
const baseProfileId = profileId(baseProfile);
const packIdentity = `${baseProfile.metadata.namespace}/built-in`;
const profiles = [...new Set([baseProfile, ...hostBindings.map(([profile]) => profile)])];
const profilesWithReasoningDefault = profiles.filter(
  (profile) => profile.spec.common?.behavior?.chat?.defaults?.reasoning?.level !== undefined,
);

export function hasBuiltInReasoningDefault(provider: string, runtime: string): boolean {
  return profilesWithReasoningDefault.some(
    (profile) =>
      (profile.appliesTo?.providers?.includes(provider) ?? true) &&
      (profile.appliesTo?.runtimes?.includes(runtime) ?? true),
  );
}

const resolvePreparedBuiltInProfile = prepareOpenClawModelProfiles(
  {
    schemaVersion: 2,
    profiles,
    bindings: hostBindings.map(([profile, selector]) => ({
      selector,
      profileId: profileId(profile),
    })),
  },
  {
    fallbackProfileId: baseProfileId,
    baseProfileIds: [baseProfileId],
    packIdentities: Object.fromEntries(
      profiles.map((profile) => [profileId(profile), packIdentity]),
    ),
  },
);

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
