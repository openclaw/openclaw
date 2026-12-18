import type { AgentProfileV2PromptSource, AgentProfileV2Resolved } from "agentprofiles";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderSystemPromptContributionContext } from "../plugins/provider-authentication.types.js";
import { resolveGpt5PromptOverlayMode } from "./gpt5-prompt-overlay.js";
import { recordModelFallbackStop } from "./model-fallback-stop.js";
import type {
  ProviderSystemPromptContribution,
  ProviderSystemPromptSectionId,
} from "./system-prompt-contribution.js";
import { PROVIDER_DYNAMIC_SUFFIX_BUDGET_BYTES } from "./system-prompt-manifest.js";

type ProfilePromptOrigins = NonNullable<
  ProviderSystemPromptContributionContext["profilePromptOrigins"]
>;
type PreparedModelProfilePrompt = Readonly<{
  contribution?: ProviderSystemPromptContribution;
  origins: ProfilePromptOrigins;
}>;

function unsupportedProfilePrompt(message: string): never {
  const error = new Error(message);
  recordModelFallbackStop(error);
  throw error;
}

function inlinePromptText(
  source: AgentProfileV2PromptSource | null | undefined,
): string | undefined {
  if (source === undefined || source === null) {
    return undefined;
  }
  if (!("text" in source)) {
    unsupportedProfilePrompt(
      "Model profile prompt files require a pack-local file loader. Use inline text here.",
    );
  }
  return source.text;
}

export function prepareModelProfilePrompt(
  resolved: AgentProfileV2Resolved,
): PreparedModelProfilePrompt {
  const prompt = resolved.common?.behavior?.chat?.prompt;
  const instructionOrigin = resolved.origins["/behavior/chat/prompt/instructions"];
  const runtimeOrigin = resolved.origins["/behavior/chat/prompt/runtimeInstructions"];
  const sectionReplacements: Partial<Record<ProviderSystemPromptSectionId, string>> = {};
  const sectionOverrides: Partial<Record<ProviderSystemPromptSectionId, string>> = {};
  for (const [id, source] of Object.entries(prompt?.sectionReplacements ?? {})) {
    if (
      id !== "interaction_style" &&
      id !== "execution_bias" &&
      (id !== "tool_call_style" || source !== null)
    ) {
      unsupportedProfilePrompt(
        `Unsupported model profile section replacement: ${id}. Remove this replacement from the profile.`,
      );
    }
    const origin = resolved.origins["/behavior/chat/prompt/sectionReplacements/" + id];
    if (origin) {
      sectionReplacements[id] = origin.profileId;
    }
    const text = inlinePromptText(source);
    if (text !== undefined) {
      sectionOverrides[id] = text;
    }
  }
  const stablePrefix = inlinePromptText(prompt?.instructions);
  const dynamicSuffix = inlinePromptText(prompt?.runtimeInstructions);
  if (
    dynamicSuffix !== undefined &&
    Buffer.byteLength(dynamicSuffix) > PROVIDER_DYNAMIC_SUFFIX_BUDGET_BYTES
  ) {
    unsupportedProfilePrompt(
      `Model profile runtime instructions exceed the dynamic suffix byte budget. Shorten the text to ${PROVIDER_DYNAMIC_SUFFIX_BUDGET_BYTES} UTF-8 bytes or fewer.`,
    );
  }
  const contribution =
    stablePrefix !== undefined ||
    dynamicSuffix !== undefined ||
    Object.keys(sectionOverrides).length > 0
      ? Object.freeze({
          ...(stablePrefix !== undefined ? { stablePrefix } : {}),
          ...(dynamicSuffix !== undefined ? { dynamicSuffix } : {}),
          sectionOverrides: Object.freeze(sectionOverrides),
        })
      : undefined;
  return Object.freeze({
    contribution,
    origins: Object.freeze({
      ...(instructionOrigin ? { instructions: instructionOrigin.profileId } : {}),
      ...(runtimeOrigin ? { runtimeInstructions: runtimeOrigin.profileId } : {}),
      sectionReplacements: Object.freeze(sectionReplacements),
    }),
  });
}

export function resolveModelProfilePrompt(
  prompt: PreparedModelProfilePrompt | undefined,
  config: OpenClawConfig | undefined,
  providerId: string | undefined,
): ProviderSystemPromptContribution | undefined {
  const contribution = prompt?.contribution;
  if (
    !contribution ||
    prompt?.origins.sectionReplacements?.interaction_style !== "openclaw/gpt-5" ||
    resolveGpt5PromptOverlayMode(config, undefined, { providerId }) !== "off"
  ) {
    return contribution;
  }
  const sectionOverrides = { ...contribution.sectionOverrides };
  delete sectionOverrides.interaction_style;
  return Object.freeze({ ...contribution, sectionOverrides: Object.freeze(sectionOverrides) });
}
