import { normalizeProviderPromptBlock } from "./system-prompt-policy-sections.js";

export type ProviderSystemPromptSectionId =
  | "interaction_style"
  | "tool_call_style"
  | "execution_bias";

export type ProviderSystemPromptContribution = {
  stablePrefix?: string;
  dynamicSuffix?: string;
  sectionOverrides?: Partial<Record<ProviderSystemPromptSectionId, string>>;
};

/** Keep section identity in resume fingerprints even when two blocks contain identical prose. */
export function nativeModelProfilePromptBlocks(
  contribution: Readonly<ProviderSystemPromptContribution>,
) {
  return [
    normalizeProviderPromptBlock(contribution.sectionOverrides?.interaction_style),
    normalizeProviderPromptBlock(contribution.sectionOverrides?.execution_bias),
    normalizeProviderPromptBlock(contribution.stablePrefix),
    normalizeProviderPromptBlock(contribution.sectionOverrides?.tool_call_style),
    normalizeProviderPromptBlock(contribution.dynamicSuffix),
  ] as const;
}

/** Native envelopes carry additive guidance and retain their own system sections. */
export function formatNativeModelProfilePrompt(
  contribution: Readonly<ProviderSystemPromptContribution> | undefined,
  instructions = "",
): string {
  if (!contribution) {
    return instructions;
  }
  const [style, execution, prefix, tools, suffix] = nativeModelProfilePromptBlocks(contribution);
  return [style, execution, prefix, tools, instructions, suffix].filter(Boolean).join("\n\n");
}
