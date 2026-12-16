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
import { AMAZON_BEDROCK_CLAUDE_MODEL_PROFILE } from "./amazon-bedrock-claude-cache.generated.js";
import { ANTHROPIC_HAIKU_55_MODEL_PROFILE } from "./anthropic-haiku-5-5.generated.js";
import { ANTHROPIC_OPUS_55_MODEL_PROFILE } from "./anthropic-opus-5-5.generated.js";
import { ANTHROPIC_OPUS_SONNET_5_MODEL_PROFILE } from "./anthropic-opus-sonnet-5.generated.js";
import { ANTHROPIC_SONNET_55_MODEL_PROFILE } from "./anthropic-sonnet-5-5.generated.js";
import { BASE_MODEL_PROFILE_YAML } from "./base.generated.js";
import { BASETEN_DEEPSEEK_V41_FLASH_MODEL_PROFILE } from "./baseten-deepseek-v4-1-flash.generated.js";
import { DEEPINFRA_ANTHROPIC_MODEL_PROFILE } from "./deepinfra-anthropic.generated.js";
import { DEEPSEEK_FLASH_MODEL_PROFILE } from "./deepseek-flash.generated.js";
import { DEEPSEEK_V4_FLASH_VISION_EXP_MODEL_PROFILE } from "./deepseek-v4-flash-vision-exp.generated.js";
import { DEEPSEEK_V4_FLASH_MODEL_PROFILE } from "./deepseek-v4-flash.generated.js";
import { DEEPSEEK_V4_PRO_MODEL_PROFILE } from "./deepseek-v4-pro.generated.js";
import { GOOGLE_GEMINI_3_5_FLASH_MODEL_PROFILE } from "./google-gemini-3-5-flash.generated.js";
import { GOOGLE_GEMINI_3_7_FLASH_MODEL_PROFILE } from "./google-gemini-3-7-flash.generated.js";
import { GOOGLE_GEMINI_3_8_FLASH_MODEL_PROFILE } from "./google-gemini-3-8-flash.generated.js";
import { GOOGLE_GEMINI_4_ARGON_MODEL_PROFILE } from "./google-gemini-4-argon.generated.js";
import { GPT5_MODEL_PROFILE } from "./gpt-5.generated.js";
import { KIMI_K3_MODEL_PROFILE } from "./kimi-k3.generated.js";
import { META_MUSE_SPARK_1_3_MODEL_PROFILE } from "./meta-muse-spark-1-3.generated.js";
import { META_MUSE_SPARK_STANDARD_MODEL_PROFILE } from "./meta-muse-spark-standard.generated.js";
import { META_MUSE_WONDER_1_0_MODEL_PROFILE } from "./meta-muse-wonder-1-0.generated.js";
import { MINIMAX_M3_MODEL_PROFILE } from "./minimax-m3.generated.js";
import { MINIMAX_M31_FLASH_MODEL_PROFILE } from "./minimax-m31-flash.generated.js";
import { MISTRAL_MEDIUM_3_5_MODEL_PROFILE } from "./mistral-medium-3-5.generated.js";
import { MOONSHOT_KIMI_K3_MODEL_PROFILE } from "./moonshot-kimi-k3.generated.js";
import { OPENAI_GPT5_MODEL_PROFILE } from "./openai-gpt-5.generated.js";
import { OPENAI_MODEL_PROFILE } from "./openai.generated.js";
import { OPENROUTER_DEEPSEEK_V4_MODEL_PROFILE } from "./openrouter-deepseek-v4.generated.js";
import { PARTICLE_1_MODEL_PROFILE } from "./particle-1.generated.js";
import { QWEN_38_FLASH_MODEL_PROFILE } from "./qwen-3-8-flash.generated.js";
import { QWEN_38_MAX_MODEL_PROFILE } from "./qwen-3-8-max.generated.js";
import { QWEN_4_MAX_MODEL_PROFILE } from "./qwen-4-max.generated.js";
import { QWEN_TOKEN_PLAN_DEEPSEEK_V4_PRO_MODEL_PROFILE } from "./qwen-token-plan-deepseek-v4-pro.generated.js";
import { QWEN_TOKEN_PLAN_GLM_5_1_MODEL_PROFILE } from "./qwen-token-plan-glm-5-1.generated.js";
import { QWEN_TOKEN_PLAN_GLM_5_2_MODEL_PROFILE } from "./qwen-token-plan-glm-5-2.generated.js";
import { QWEN_TOKEN_PLAN_GLM_5_MODEL_PROFILE } from "./qwen-token-plan-glm-5.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_38_FLASH_MODEL_PROFILE } from "./qwen-token-plan-qwen-3-8-flash.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_38_MAX_MODEL_PROFILE } from "./qwen-token-plan-qwen-3-8-max.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_4_MAX_MODEL_PROFILE } from "./qwen-token-plan-qwen-4-max.generated.js";
import { QWEN_TOKEN_PLAN_THINKING_ONLY_MODEL_PROFILE } from "./qwen-token-plan-thinking-only.generated.js";
import { VERCEL_CLAUDE_OPUS_4_6_MODEL_PROFILE } from "./vercel-claude-opus-4-6.generated.js";
import { VLLM_NEMOTRON_3_SUPER_MODEL_PROFILE } from "./vllm-nemotron-3-super.generated.js";
import { XIAOMI_MIMO_2_6_FLASH_MODEL_PROFILE } from "./xiaomi-mimo-2-6-flash.generated.js";
import { XIAOMI_MIMO_2_6_PRO_MODEL_PROFILE } from "./xiaomi-mimo-2-6-pro.generated.js";
import { ZAI_GLM_52_MODEL_PROFILE } from "./zai-glm-5-2.generated.js";
import { ZAI_GLM_53_MODEL_PROFILE } from "./zai-glm-5-3.generated.js";
import { ZAI_GLM_54_MODEL_PROFILE } from "./zai-glm-5-4.generated.js";

type HostBinding = readonly [
  profile: AgentProfileV2Resource,
  selector: AgentProfileV2BindingSelector,
];

const hostBindings: readonly HostBinding[] = [
  [GPT5_MODEL_PROFILE, { classId: GPT5_PROMPT_CLASS }],
  [OPENAI_GPT5_MODEL_PROFILE, { classId: "openclaw:openai-gpt-5" }],
  [OPENAI_MODEL_PROFILE, { classId: "openclaw:openai" }],
  [GOOGLE_GEMINI_3_5_FLASH_MODEL_PROFILE, { canonicalModelId: "gemini-3.5-flash" }],
  [GOOGLE_GEMINI_3_7_FLASH_MODEL_PROFILE, { canonicalModelId: "gemini-3.7-flash" }],
  [GOOGLE_GEMINI_3_8_FLASH_MODEL_PROFILE, { canonicalModelId: "gemini-3.8-flash" }],
  [GOOGLE_GEMINI_4_ARGON_MODEL_PROFILE, { canonicalModelId: "gemini-4-argon" }],
  [ANTHROPIC_OPUS_55_MODEL_PROFILE, { classId: "openclaw:anthropic-opus-5-5" }],
  [ANTHROPIC_SONNET_55_MODEL_PROFILE, { classId: "openclaw:anthropic-sonnet-5-5" }],
  [AMAZON_BEDROCK_CLAUDE_MODEL_PROFILE, { classId: "openclaw:amazon-bedrock-claude-cache" }],
  [ANTHROPIC_HAIKU_55_MODEL_PROFILE, { classId: "openclaw:anthropic-haiku-5-5" }],
  [ANTHROPIC_OPUS_SONNET_5_MODEL_PROFILE, { classId: "openclaw:anthropic-opus-sonnet-5" }],
  [VERCEL_CLAUDE_OPUS_4_6_MODEL_PROFILE, { canonicalModelId: "anthropic/claude-opus-4.6" }],
  [MOONSHOT_KIMI_K3_MODEL_PROFILE, { canonicalModelId: "kimi-k3" }],
  [PARTICLE_1_MODEL_PROFILE, { canonicalModelId: "particle-ai/particle-1" }],
  [MINIMAX_M31_FLASH_MODEL_PROFILE, { canonicalModelId: "MiniMax-M3.1-Flash" }],
  [MINIMAX_M3_MODEL_PROFILE, { canonicalModelId: "MiniMax-M3" }],
  [KIMI_K3_MODEL_PROFILE, { canonicalModelId: "k3" }],
  [ZAI_GLM_52_MODEL_PROFILE, { canonicalModelId: "glm-5.2" }],
  [BASETEN_DEEPSEEK_V41_FLASH_MODEL_PROFILE, { classId: "openclaw:baseten-deepseek-v4-1-flash" }],
  [DEEPINFRA_ANTHROPIC_MODEL_PROFILE, { classId: "openclaw:deepinfra-anthropic" }],
  [MISTRAL_MEDIUM_3_5_MODEL_PROFILE, { canonicalModelId: "mistral-medium-3-5" }],
  [ZAI_GLM_53_MODEL_PROFILE, { canonicalModelId: "glm-5.3" }],
  [ZAI_GLM_54_MODEL_PROFILE, { canonicalModelId: "glm-5.4" }],
  [QWEN_38_FLASH_MODEL_PROFILE, { canonicalModelId: "qwen3.8-flash" }],
  [QWEN_TOKEN_PLAN_DEEPSEEK_V4_PRO_MODEL_PROFILE, { canonicalModelId: "deepseek-v4-pro" }],
  [VLLM_NEMOTRON_3_SUPER_MODEL_PROFILE, { canonicalModelId: "nemotron-3-super" }],
  [QWEN_38_MAX_MODEL_PROFILE, { canonicalModelId: "qwen3.8-max" }],
  [QWEN_TOKEN_PLAN_GLM_5_1_MODEL_PROFILE, { canonicalModelId: "glm-5.1" }],
  [XIAOMI_MIMO_2_6_PRO_MODEL_PROFILE, { canonicalModelId: "mimo-v2.6-pro" }],
  [XIAOMI_MIMO_2_6_FLASH_MODEL_PROFILE, { canonicalModelId: "mimo-v2.6-flash" }],
  [QWEN_4_MAX_MODEL_PROFILE, { canonicalModelId: "qwen4-max" }],
  [QWEN_TOKEN_PLAN_QWEN_38_MAX_MODEL_PROFILE, { canonicalModelId: "qwen3.8-max" }],
  [QWEN_TOKEN_PLAN_QWEN_4_MAX_MODEL_PROFILE, { canonicalModelId: "qwen4-max" }],
  [
    QWEN_TOKEN_PLAN_THINKING_ONLY_MODEL_PROFILE,
    { classId: "openclaw:qwen-token-plan-thinking-only" },
  ],
  [QWEN_TOKEN_PLAN_GLM_5_MODEL_PROFILE, { canonicalModelId: "glm-5" }],
  [QWEN_TOKEN_PLAN_GLM_5_2_MODEL_PROFILE, { canonicalModelId: "glm-5.2" }],
  [QWEN_TOKEN_PLAN_QWEN_38_FLASH_MODEL_PROFILE, { canonicalModelId: "qwen3.8-flash" }],
  [META_MUSE_SPARK_1_3_MODEL_PROFILE, { canonicalModelId: "muse-spark-1.3" }],
  [META_MUSE_SPARK_STANDARD_MODEL_PROFILE, { canonicalModelId: "muse-spark-1.3-contributor" }],
  [META_MUSE_SPARK_STANDARD_MODEL_PROFILE, { canonicalModelId: "muse-spark-1.2" }],
  [META_MUSE_SPARK_STANDARD_MODEL_PROFILE, { canonicalModelId: "muse-spark-1.2-contributor" }],
  [META_MUSE_SPARK_STANDARD_MODEL_PROFILE, { canonicalModelId: "muse-spark-1.1" }],
  [META_MUSE_WONDER_1_0_MODEL_PROFILE, { canonicalModelId: "muse-wonder-1.0" }],
  [OPENROUTER_DEEPSEEK_V4_MODEL_PROFILE, { classId: "openclaw:openrouter-deepseek-v4" }],
  [DEEPSEEK_V4_FLASH_MODEL_PROFILE, { canonicalModelId: "deepseek-v4-flash" }],
  [
    DEEPSEEK_V4_FLASH_VISION_EXP_MODEL_PROFILE,
    { canonicalModelId: "deepseek-v4-flash-vision-exp" },
  ],
  [DEEPSEEK_V4_PRO_MODEL_PROFILE, { canonicalModelId: "deepseek-v4-pro" }],
  [DEEPSEEK_FLASH_MODEL_PROFILE, { canonicalModelId: "deepseek-flash" }],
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
