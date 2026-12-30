import type { AuthChoice, AuthChoiceGroupId } from "./onboard-types.js";

export type AuthChoiceOption = {
  value: AuthChoice;
  label: string;
  hint?: string;
  providerId?: string;
  groupId?: AuthChoiceGroupId;
  groupLabel?: string;
  groupHint?: string;
  assistantPriority?: number;
  assistantVisibility?: "visible" | "manual-only" | "detected-only";
  modelTarget?: "utility";
  onboardingFeatured?: boolean;
  onboardingFree?: boolean;
};

export type AuthChoiceGroup = {
  value: AuthChoiceGroupId;
  label: string;
  hint?: string;
  methodMessage?: string;
  providerIds?: string[];
  options: AuthChoiceOption[];
};

export const CORE_AUTH_CHOICE_OPTIONS: ReadonlyArray<AuthChoiceOption> = [
  {
    value: "custom-api-key",
    label: "Custom Provider",
    hint: "Any OpenAI or Anthropic compatible endpoint",
    groupId: "custom",
    groupLabel: "Custom Provider",
    groupHint: "Any OpenAI or Anthropic compatible endpoint",
  },
];

export const GENERIC_PROVIDER_AUTH_CHOICES: ReadonlyArray<AuthChoice> = [
  "setup-token",
  "token",
  "apiKey",
];

export function formatStaticAuthChoiceChoicesForCli(): string {
  return [
    ...CORE_AUTH_CHOICE_OPTIONS.map((opt) => opt.value),
    ...GENERIC_PROVIDER_AUTH_CHOICES,
    "skip",
  ].join("|");
}
