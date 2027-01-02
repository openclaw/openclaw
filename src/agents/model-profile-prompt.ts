import type { AgentProfileV2PromptSource, AgentProfileV2Resolved } from "agentprofiles";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderSystemPromptContributionContext } from "../plugins/provider-authentication.types.js";
import { recordModelFallbackStop } from "./model-fallback-stop.js";
import { profileInteractionStyleEnabled } from "./model-profiles/openai-personality.js";
import type {
  ProviderSystemPromptContribution,
  ProviderSystemPromptSectionId,
} from "./system-prompt-contribution.js";
import { MODEL_PROFILE_PROMPT_BUDGET_BYTES } from "./system-prompt-manifest.js";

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
  field: keyof typeof MODEL_PROFILE_PROMPT_BUDGET_BYTES,
): string | undefined {
  if (source === undefined || source === null) {
    return undefined;
  }
  if (typeof source.text !== "string") {
    unsupportedProfilePrompt(
      "Model profile prompt files require a pack-local file loader. Use inline text here.",
    );
  }
  const budget = MODEL_PROFILE_PROMPT_BUDGET_BYTES[field];
  if (Buffer.byteLength(source.text) > budget) {
    unsupportedProfilePrompt(
      `Model profile prompt ${field} exceeds its byte budget. Shorten the text to ${budget} UTF-8 bytes or fewer.`,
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
    if (id !== "tool_call_style") {
      const text = inlinePromptText(source, id);
      if (text !== undefined) {
        sectionOverrides[id] = text;
      }
    }
  }
  const stablePrefix = inlinePromptText(prompt?.instructions, "instructions");
  const dynamicSuffix = inlinePromptText(prompt?.runtimeInstructions, "runtimeInstructions");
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
    contribution?.sectionOverrides?.interaction_style === undefined ||
    profileInteractionStyleEnabled(
      prompt?.origins.sectionReplacements?.interaction_style,
      config,
      providerId,
    )
  ) {
    return contribution;
  }
  const { interaction_style: _style, ...sectionOverrides } = contribution.sectionOverrides;
  return Object.freeze({ ...contribution, sectionOverrides: Object.freeze(sectionOverrides) });
}
