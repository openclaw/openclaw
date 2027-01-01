import { expectDefined } from "@openclaw/normalization-core/expect";
import {
  type AgentProfileV2BindingSelector,
  type AgentProfileV2Resource,
  parseAgentProfileV2Yaml,
} from "agentprofiles";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import { GPT5_PROMPT_CLASS } from "../model-selection-profile-classes.js";
import { BASE_MODEL_PROFILE_YAML } from "./base.generated.js";
import { GPT5_MODEL_PROFILE } from "./gpt-5.generated.js";
import {
  PLUGIN_MODEL_PROFILE_ANCESTORS,
  PLUGIN_MODEL_PROFILE_BINDINGS,
} from "./plugin-bindings.generated.js";
import { BUILT_IN_MODEL_PROFILE_IDS } from "./public-ids.generated.js";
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
const selectableProfiles = [...new Set([baseProfile, ...hostBindings.map(([profile]) => profile)])];
const profiles = [...selectableProfiles, ...PLUGIN_MODEL_PROFILE_ANCESTORS];

export const resolvePreparedBuiltInProfile = prepareOpenClawModelProfiles(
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
    explicitProfileIds: BUILT_IN_MODEL_PROFILE_IDS,
    packIdentities: Object.fromEntries(
      profiles.map((profile) => [profileId(profile), packIdentity]),
    ),
  },
);

const builtInProfileRegistry = resolvePreparedBuiltInProfile.prepared;
export const profilesWithReasoningDefault = selectableProfiles.flatMap((profile) => {
  const id = profileId(profile);
  const ancestry = expectDefined(builtInProfileRegistry.data.chains[id], `profile chain for ${id}`);
  return ancestry.some(
    (ancestor) => ancestor.spec.common?.behavior?.chat?.defaults?.reasoning?.level !== undefined,
  )
    ? [ancestry]
    : [];
});
