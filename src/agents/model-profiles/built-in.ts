import { parseAgentProfileV2Yaml } from "agentprofiles";
import { prepareOpenClawModelProfiles } from "../model-profile.js";
import type { ProviderModelProfilePolicy, PreparedModelProfile } from "../model-profile.types.js";
import {
  GPT5_PROMPT_CLASS,
  resolveModelProfileClasses,
} from "../model-selection-profile-classes.js";
import { ANTHROPIC_HAIKU_55_MODEL_PROFILE } from "./anthropic-haiku-5-5.generated.js";
import { ANTHROPIC_OPUS_55_MODEL_PROFILE } from "./anthropic-opus-5-5.generated.js";
import { ANTHROPIC_SONNET_55_MODEL_PROFILE } from "./anthropic-sonnet-5-5.generated.js";
import { BASE_MODEL_PROFILE_YAML } from "./base.generated.js";
import { DEEPSEEK_V4_FLASH_MODEL_PROFILE } from "./deepseek-v4-flash.generated.js";
import { GOOGLE_GEMINI_3_5_FLASH_MODEL_PROFILE } from "./google-gemini-3-5-flash.generated.js";
import { GPT5_MODEL_PROFILE } from "./gpt-5.generated.js";
import { META_EMBEDDED_MAX_CAPABLE_MODEL_PROFILE } from "./meta-embedded-max-capable.generated.js";
import { META_MUSE_SPARK_1_3_MODEL_PROFILE } from "./meta-muse-spark-1-3.generated.js";
import { MINIMAX_M31_FLASH_MODEL_PROFILE } from "./minimax-m31-flash.generated.js";
import { OPENAI_GPT5_MODEL_PROFILE } from "./openai-gpt-5.generated.js";
import { OPENAI_MODEL_PROFILE } from "./openai.generated.js";
import { QWEN_38_FLASH_MODEL_PROFILE } from "./qwen-3-8-flash.generated.js";
import { QWEN_38_MAX_MODEL_PROFILE } from "./qwen-3-8-max.generated.js";
import { QWEN_4_MAX_MODEL_PROFILE } from "./qwen-4-max.generated.js";
import { QWEN_TOKEN_PLAN_GLM_5_MODEL_PROFILE } from "./qwen-token-plan-glm-5.generated.js";
import { QWEN_TOKEN_PLAN_QWEN_4_MAX_MODEL_PROFILE } from "./qwen-token-plan-qwen-4-max.generated.js";
import { ZAI_GLM_52_MODEL_PROFILE } from "./zai-glm-5-2.generated.js";
import { ZAI_GLM_53_MODEL_PROFILE } from "./zai-glm-5-3.generated.js";

const BASE_PROFILE_ID = "openclaw/base";

const profiles = [
  parseAgentProfileV2Yaml(BASE_MODEL_PROFILE_YAML),
  GPT5_MODEL_PROFILE,
  OPENAI_GPT5_MODEL_PROFILE,
  OPENAI_MODEL_PROFILE,
  GOOGLE_GEMINI_3_5_FLASH_MODEL_PROFILE,
  ANTHROPIC_OPUS_55_MODEL_PROFILE,
  ANTHROPIC_SONNET_55_MODEL_PROFILE,
  ANTHROPIC_HAIKU_55_MODEL_PROFILE,
  MINIMAX_M31_FLASH_MODEL_PROFILE,
  ZAI_GLM_52_MODEL_PROFILE,
  ZAI_GLM_53_MODEL_PROFILE,
  META_EMBEDDED_MAX_CAPABLE_MODEL_PROFILE,
  QWEN_TOKEN_PLAN_QWEN_4_MAX_MODEL_PROFILE,
  META_MUSE_SPARK_1_3_MODEL_PROFILE,
  QWEN_38_FLASH_MODEL_PROFILE,
  QWEN_38_MAX_MODEL_PROFILE,
  QWEN_4_MAX_MODEL_PROFILE,
  QWEN_TOKEN_PLAN_GLM_5_MODEL_PROFILE,
  DEEPSEEK_V4_FLASH_MODEL_PROFILE,
];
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
    bindings: [
      { selector: { classId: GPT5_PROMPT_CLASS }, profileId: "openclaw/gpt-5" },
      { selector: { classId: "openclaw:openai-gpt-5" }, profileId: "openclaw/openai-gpt-5" },
      { selector: { classId: "openclaw:openai" }, profileId: "openclaw/openai" },
      {
        selector: { canonicalModelId: "gemini-3.5-flash" },
        profileId: "openclaw/google-gemini-3-5-flash",
      },
      {
        selector: { classId: "openclaw:anthropic-opus-5-5" },
        profileId: "openclaw/anthropic-opus-5-5",
      },
      {
        selector: { classId: "openclaw:anthropic-sonnet-5-5" },
        profileId: "openclaw/anthropic-sonnet-5-5",
      },
      {
        selector: { classId: "openclaw:anthropic-haiku-5-5" },
        profileId: "openclaw/anthropic-haiku-5-5",
      },
      {
        selector: { canonicalModelId: "MiniMax-M3.1-Flash" },
        profileId: "openclaw/minimax-m31-flash",
      },
      { selector: { canonicalModelId: "glm-5.2" }, profileId: "openclaw/zai-glm-5-2" },
      { selector: { canonicalModelId: "glm-5.3" }, profileId: "openclaw/zai-glm-5-3" },
      { selector: { canonicalModelId: "qwen3.8-flash" }, profileId: "openclaw/qwen-3-8-flash" },
      { selector: { canonicalModelId: "qwen3.8-max" }, profileId: "openclaw/qwen-3-8-max" },
      { selector: { canonicalModelId: "qwen4-max" }, profileId: "openclaw/qwen-4-max" },
      {
        selector: { canonicalModelId: "muse-spark-1.3" },
        profileId: "openclaw/meta-embedded-max-capable",
      },
      {
        selector: { canonicalModelId: "muse-wonder-1.0" },
        profileId: "openclaw/meta-embedded-max-capable",
      },
      {
        selector: { canonicalModelId: "qwen4-max" },
        profileId: "openclaw/qwen-token-plan-qwen-4-max",
      },
      { selector: { canonicalModelId: "glm-5" }, profileId: "openclaw/qwen-token-plan-glm-5" },
      {
        selector: { canonicalModelId: "muse-spark-1.3" },
        profileId: "openclaw/meta-muse-spark-1-3",
      },
      {
        selector: { canonicalModelId: "deepseek-v4-flash" },
        profileId: "openclaw/deepseek-v4-flash",
      },
    ],
  },
  {
    fallbackProfileId: BASE_PROFILE_ID,
    baseProfileIds: [BASE_PROFILE_ID],
    packIdentities: {
      [BASE_PROFILE_ID]: "openclaw/built-in",
      "openclaw/gpt-5": "openclaw/built-in",
      "openclaw/openai-gpt-5": "openclaw/built-in",
      "openclaw/openai": "openclaw/built-in",
      "openclaw/google-gemini-3-5-flash": "openclaw/built-in",
      "openclaw/anthropic-opus-5-5": "openclaw/built-in",
      "openclaw/anthropic-sonnet-5-5": "openclaw/built-in",
      "openclaw/anthropic-haiku-5-5": "openclaw/built-in",
      "openclaw/minimax-m31-flash": "openclaw/built-in",
      "openclaw/zai-glm-5-2": "openclaw/built-in",
      "openclaw/zai-glm-5-3": "openclaw/built-in",
      "openclaw/meta-embedded-max-capable": "openclaw/built-in",
      "openclaw/qwen-token-plan-qwen-4-max": "openclaw/built-in",
      "openclaw/meta-muse-spark-1-3": "openclaw/built-in",
      "openclaw/qwen-3-8-flash": "openclaw/built-in",
      "openclaw/qwen-3-8-max": "openclaw/built-in",
      "openclaw/qwen-4-max": "openclaw/built-in",
      "openclaw/qwen-token-plan-glm-5": "openclaw/built-in",
      "openclaw/deepseek-v4-flash": "openclaw/built-in",
    },
  },
);

type BuiltInContext = Parameters<typeof resolvePreparedBuiltInProfile>[0] & {
  catalogCanonicalModelId?: string;
};
type BuiltInSelection = Parameters<typeof resolvePreparedBuiltInProfile>[1];
export function resolveBuiltInModelProfile(
  context: BuiltInContext & { runtime: "embedded" },
  selection?: BuiltInSelection,
  policy?: ProviderModelProfilePolicy,
): PreparedModelProfile & Required<Pick<PreparedModelProfile, "toolSearch">>;
export function resolveBuiltInModelProfile(
  context: BuiltInContext,
  selection?: BuiltInSelection,
  policy?: ProviderModelProfilePolicy,
): PreparedModelProfile;
export function resolveBuiltInModelProfile(
  context: BuiltInContext,
  selection?: BuiltInSelection,
  policy?: ProviderModelProfilePolicy,
): PreparedModelProfile {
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

export const BASE_TOOL_SEARCH_PROFILE = builtInBase.toolSearch;
