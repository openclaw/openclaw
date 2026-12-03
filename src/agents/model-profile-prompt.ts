import type { AgentProfileV2PromptSource, AgentProfileV2Resolved } from "agentprofiles";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderSystemPromptContributionContext } from "../plugins/provider-authentication.types.js";
import { resolveGpt5PromptOverlayMode } from "./gpt5-prompt-overlay.js";
import type {
  ProviderSystemPromptContribution,
  ProviderSystemPromptSectionId,
} from "./system-prompt-contribution.js";

type ProfilePromptOrigins = NonNullable<
  ProviderSystemPromptContributionContext["profilePromptOrigins"]
>;
export type PreparedModelProfilePrompt = Readonly<{
  contribution?: ProviderSystemPromptContribution;
  origins: ProfilePromptOrigins;
}>;

const sectionIds: readonly ProviderSystemPromptSectionId[] = [
  "interaction_style",
  "tool_call_style",
  "execution_bias",
];

function inlinePromptText(
  source: AgentProfileV2PromptSource | null | undefined,
): string | undefined {
  if (source === undefined || source === null) {
    return undefined;
  }
  if (!("text" in source)) {
    throw new Error("Model profile prompt files require a pack-local file loader.");
  }
  return source.text;
}

/** Project once from canonical values and origins; null still has an authoritative origin. */
export function prepareModelProfilePrompt(
  resolved: AgentProfileV2Resolved,
): PreparedModelProfilePrompt {
  const prompt = resolved.common?.behavior?.chat?.prompt;
  const instructionOrigin = resolved.origins["/behavior/chat/prompt/instructions"];
  const sectionReplacements: Partial<Record<ProviderSystemPromptSectionId, string>> = {};
  const sectionOverrides: Partial<Record<ProviderSystemPromptSectionId, string>> = {};
  for (const id of sectionIds) {
    const origin = resolved.origins["/behavior/chat/prompt/sectionReplacements/" + id];
    if (origin) {
      sectionReplacements[id] = origin.profileId;
    }
    const text = inlinePromptText(prompt?.sectionReplacements?.[id]);
    if (text !== undefined) {
      sectionOverrides[id] = text;
    }
  }
  const stablePrefix = inlinePromptText(prompt?.instructions);
  const contribution =
    stablePrefix !== undefined || Object.keys(sectionOverrides).length > 0
      ? Object.freeze({
          ...(stablePrefix !== undefined ? { stablePrefix } : {}),
          sectionOverrides: Object.freeze(sectionOverrides),
        })
      : undefined;
  return Object.freeze({
    contribution,
    origins: Object.freeze({
      ...(instructionOrigin ? { instructions: instructionOrigin.profileId } : {}),
      sectionReplacements: Object.freeze(sectionReplacements),
    }),
  });
}

/** The existing personality switch controls only the shared default, never authored text. */
export function resolveModelProfilePrompt(
  prompt: PreparedModelProfilePrompt | undefined,
  config: OpenClawConfig | undefined,
  providerId: string,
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
  return { ...contribution, sectionOverrides };
}
