import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { compareProviderAuthChoiceGroups } from "../plugins/provider-auth-choice-order.js";
import type { ProviderAuthChoiceMetadata } from "../plugins/provider-auth-choices.js";
import type { ProviderInstallCatalogEntry } from "../plugins/provider-install-catalog.js";

type SetupInferenceOptionPresentation = {
  modelTarget?: "utility";
  id: string;
  brandId?: string;
  label: string;
  hint?: string;
  icon?: string;
  website?: string;
};

export type SetupInferenceManualProvider = SetupInferenceOptionPresentation & {
  groupLabel?: string;
};

export type SetupInferenceAuthOption = SetupInferenceOptionPresentation & {
  actionLabel?: string;
  kind: "oauth" | "device-code" | "install" | "custom";
  featured: boolean;
  free?: true;
  groupLabel?: string;
};

type ChoicePresentationSource = Pick<
  ProviderAuthChoiceMetadata,
  "choiceId" | "providerId" | "choiceLabel" | "choiceHint" | "icon" | "website" | "modelTarget"
>;

function projectChoicePresentation(
  choice: ChoicePresentationSource,
  id = choice.choiceId.trim(),
): SetupInferenceOptionPresentation {
  return {
    id,
    ...(choice.modelTarget ? { modelTarget: choice.modelTarget } : {}),
    brandId: choice.providerId,
    label: choice.choiceLabel,
    ...(choice.choiceHint?.trim() ? { hint: choice.choiceHint.trim() } : {}),
    ...(choice.icon ? { icon: choice.icon } : {}),
    ...(choice.website ? { website: choice.website } : {}),
  };
}

function compareSetupInferenceOptions(
  a: SetupInferenceOptionPresentation & { featured?: boolean; groupLabel?: string },
  b: SetupInferenceOptionPresentation & { featured?: boolean; groupLabel?: string },
): number {
  return (
    Number(b.featured) - Number(a.featured) ||
    compareProviderAuthChoiceGroups(
      { id: a.brandId ?? a.id, label: a.groupLabel ?? a.label },
      { id: b.brandId ?? b.id, label: b.groupLabel ?? b.label },
    ) ||
    a.label.localeCompare(b.label, "en") ||
    a.id.localeCompare(b.id, "en")
  );
}

function listSetupInferenceChoices<
  TOption extends SetupInferenceOptionPresentation & { featured?: boolean },
>(params: {
  choices: readonly ProviderAuthChoiceMetadata[];
  include: (choice: ProviderAuthChoiceMetadata) => boolean;
  project: (choice: ProviderAuthChoiceMetadata, id: string) => TOption;
  compare?: (a: TOption, b: TOption) => number;
}): TOption[] {
  const options = new Map<string, { metadata: ProviderAuthChoiceMetadata; option: TOption }>();
  for (const choice of params.choices) {
    const id = choice.choiceId.trim();
    if (
      !id ||
      options.has(id) ||
      choice.assistantVisibility === "detected-only" ||
      !supportsSetupTextInference(choice.onboardingScopes) ||
      !params.include(choice)
    ) {
      continue;
    }
    options.set(id, { metadata: choice, option: params.project(choice, id) });
  }
  if (params.compare) {
    return [...options.values()].map(({ option }) => option).toSorted(params.compare);
  }
  return [...options.values()]
    .toSorted(
      (a, b) =>
        Number(b.option.featured) - Number(a.option.featured) ||
        compareProviderAuthChoiceGroups(
          {
            id: a.metadata.groupId ?? a.metadata.providerId,
            label: a.metadata.groupLabel ?? a.metadata.choiceLabel,
          },
          {
            id: b.metadata.groupId ?? b.metadata.providerId,
            label: b.metadata.groupLabel ?? b.metadata.choiceLabel,
          },
        ) ||
        (a.metadata.assistantPriority ?? 0) - (b.metadata.assistantPriority ?? 0) ||
        a.option.label.localeCompare(b.option.label, "en") ||
        a.option.id.localeCompare(b.option.id, "en"),
    )
    .map(({ option }) => option);
}

export function listSetupInferenceInstallOptions(
  entries: readonly ProviderInstallCatalogEntry[],
  installedChoices: readonly ProviderAuthChoiceMetadata[],
): SetupInferenceAuthOption[] {
  const installed = new Set(installedChoices.map((choice) => choice.choiceId));
  const options = new Map<string, SetupInferenceAuthOption>();
  for (const entry of entries) {
    if (
      installed.has(entry.choiceId) ||
      options.has(entry.choiceId) ||
      entry.assistantVisibility === "detected-only" ||
      !supportsSetupTextInference(entry.onboardingScopes)
    ) {
      continue;
    }
    options.set(entry.choiceId, {
      ...projectChoicePresentation({
        choiceId: entry.choiceId,
        ...(entry.modelTarget ? { modelTarget: entry.modelTarget } : {}),
        providerId: entry.providerId,
        choiceLabel: entry.choiceLabel,
        choiceHint: entry.choiceHint,
      }),
      ...(entry.groupLabel?.trim() ? { groupLabel: entry.groupLabel.trim() } : {}),
      kind: "install",
      featured: false,
    });
  }
  return [...options.values()].toSorted(compareSetupInferenceOptions);
}

export type SetupInferencePrepareOption = SetupInferenceOptionPresentation & {
  actionLabel?: string;
};

export function supportsSetupTextInference(
  scopes?: ProviderAuthChoiceMetadata["onboardingScopes"],
): boolean {
  return !scopes || scopes.includes("text-inference");
}

export function supportsSetupManualSecret(choice: ProviderAuthChoiceMetadata): boolean {
  return supportsSetupTextInference(choice.onboardingScopes) && choice.appGuidedSecret === true;
}

export function listSetupInferenceManualProviders(
  authChoices: readonly ProviderAuthChoiceMetadata[],
): SetupInferenceManualProvider[] {
  return listSetupInferenceChoices({
    choices: authChoices,
    include: supportsSetupManualSecret,
    project: (choice, id) => ({
      ...projectChoicePresentation(choice, id),
      ...(choice.groupLabel?.trim() ? { groupLabel: choice.groupLabel.trim() } : {}),
    }),
    compare: compareSetupInferenceOptions,
  });
}

export function listSetupInferenceAuthOptions(
  authChoices: readonly ProviderAuthChoiceMetadata[],
): SetupInferenceAuthOption[] {
  return listSetupInferenceChoices({
    choices: authChoices,
    include: (choice) =>
      Boolean(choice.appGuidedAuth) ||
      (choice.appGuidedSecret !== true && choice.appGuidedDiscovery !== true),
    project: (choice, id) => ({
      ...projectChoicePresentation(choice, id),
      ...(choice.groupLabel?.trim() ? { groupLabel: choice.groupLabel.trim() } : {}),
      ...(choice.appGuidedAuth && choice.appGuidedActionLabel
        ? { actionLabel: choice.appGuidedActionLabel }
        : {}),
      kind: choice.appGuidedAuth ?? "install",
      featured: choice.onboardingFeatured === true,
      ...(choice.onboardingFree ? { free: true as const } : {}),
    }),
  });
}

export function listSetupInferenceEnableOptions(
  choices: readonly ProviderAuthChoiceMetadata[],
): SetupInferenceAuthOption[] {
  return choices
    .filter(
      (choice) =>
        choice.assistantVisibility !== "detected-only" &&
        supportsSetupTextInference(choice.onboardingScopes),
    )
    .map((choice): SetupInferenceAuthOption =>
      Object.assign(
        projectChoicePresentation(choice, choice.choiceId),
        { kind: "install" as const, featured: choice.onboardingFeatured === true },
        choice.groupLabel?.trim() ? { groupLabel: choice.groupLabel.trim() } : {},
      ),
    )
    .toSorted(compareSetupInferenceOptions);
}

export function listSetupInferencePrepareOptions(
  authChoices: readonly ProviderAuthChoiceMetadata[],
): SetupInferencePrepareOption[] {
  return listSetupInferenceChoices({
    choices: authChoices,
    include: (choice) => choice.appGuidedDiscovery === true,
    project: (choice, id) => ({
      ...projectChoicePresentation(choice, id),
      actionLabel: choice.appGuidedActionLabel?.trim() || choice.choiceLabel,
    }),
  });
}

/** Outlives activation, so a later setup still checks a free account only with its free model. */
export const FREE_SETUP_CHOICE_KEY = "freeSetupChoice";

export function findSetupCredentialChoice(
  choices: readonly ProviderAuthChoiceMetadata[],
  credential: AuthProfileCredential,
): ProviderAuthChoiceMetadata | undefined {
  const saved = credential.setup;
  const freeChoice =
    credential.type === "api_key" ? credential.metadata?.[FREE_SETUP_CHOICE_KEY] : undefined;
  return choices.find((choice) =>
    saved?.authChoice
      ? choice.choiceId === saved.authChoice && choice.pluginId === saved.pluginId
      : freeChoice
        ? choice.choiceId === freeChoice &&
          normalizeProviderId(choice.providerId) === normalizeProviderId(credential.provider)
        : normalizeProviderId(choice.providerId) === normalizeProviderId(credential.provider) &&
          supportsSetupTextInference(choice.onboardingScopes) &&
          (credential.type === "oauth"
            ? Boolean(choice.appGuidedAuth)
            : choice.appGuidedSecret === true &&
              (credential.type !== "api_key" || choice.methodId !== "setup-token")),
  );
}
