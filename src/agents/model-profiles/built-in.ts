import {
  type AgentProfileV2BindingSelector,
  type AgentProfileV2Resource,
  type AgentProfileV2Task,
  parseAgentProfileV2Yaml,
} from "agentprofiles";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import type {
  EmbeddedModelProfile,
  ModelProfileContext,
  NonChatOrMixedContext,
  PreparedModelProfile,
  PreparedTaskModelProfile,
  ProviderModelProfilePolicy,
} from "../model-profile.types.js";
import {
  GPT5_PROMPT_CLASS,
  resolveModelProfileClasses,
} from "../model-selection-profile-classes.js";
import { BASE_MODEL_PROFILE_YAML } from "./base.generated.js";
import { GPT5_MODEL_PROFILE } from "./gpt-5.generated.js";
import {
  PLUGIN_MODEL_PROFILE_ANCESTORS,
  PLUGIN_MODEL_PROFILE_BINDINGS,
} from "./plugin-bindings.generated.js";
import { SMALL_MODEL_PROFILE } from "./small.generated.js";

type HostBinding = readonly [
  profile: AgentProfileV2Resource,
  selector: AgentProfileV2BindingSelector,
];

const hostBindings: readonly HostBinding[] = [
  [GPT5_MODEL_PROFILE, { classId: GPT5_PROMPT_CLASS }],
  [SMALL_MODEL_PROFILE, { modelSizeClass: "tiny" }],
  [SMALL_MODEL_PROFILE, { modelSizeClass: "small" }],
  ...PLUGIN_MODEL_PROFILE_BINDINGS,
];

function profileId({ metadata }: AgentProfileV2Resource) {
  return `${metadata.namespace}/${metadata.name}`;
}

const baseProfile = parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML);
const baseProfileId = profileId(baseProfile);
const packIdentity = `${baseProfile.metadata.namespace}/built-in`;
const boundProfiles = [...new Set(hostBindings.map(([profile]) => profile))];
const profiles = [baseProfile, ...PLUGIN_MODEL_PROFILE_ANCESTORS, ...boundProfiles];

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

const profilesById = new Map(profiles.map((profile) => [profileId(profile), profile]));
const profilesWithReasoningDefault = boundProfiles.flatMap((profile) => {
  const ancestry = [profile];
  for (let parent = profile.extends; parent;) {
    const ancestor = profilesById.get(parent);
    if (!ancestor) {
      break;
    }
    ancestry.push(ancestor);
    parent = ancestor.extends;
  }
  return ancestry.some(
    (ancestor) => ancestor.spec.common?.behavior?.chat?.defaults?.reasoning?.level !== undefined,
  )
    ? [ancestry]
    : [];
});

export function hasBuiltInReasoningDefault(provider: string, runtime: string): boolean {
  return profilesWithReasoningDefault.some((ancestry) =>
    ancestry.every(
      ({ appliesTo }) =>
        (appliesTo?.providers?.includes(provider) ?? true) &&
        (appliesTo?.runtimes?.includes(runtime) ?? true),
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
