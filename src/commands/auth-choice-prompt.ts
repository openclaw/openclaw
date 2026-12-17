import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { expectDefined } from "@openclaw/normalization-core";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import type { WizardPrompter, WizardSelectOption } from "../wizard/prompts.js";
import {
  buildAuthChoiceGroups,
  compareAuthChoiceGroups,
  isFeaturedAuthChoiceGroup,
} from "./auth-choice-options.js";
import type { AuthChoiceGroup } from "./auth-choice-options.static.js";
import type { AuthChoice } from "./onboard-types.js";

const BACK_VALUE = "__back";
const MORE_VALUE = "__more";
const KEEP_CURRENT_AUTH_CHOICE = "__keep-current";
const PROVIDER_SEARCH_MESSAGE =
  "Model/auth provider\nProvider not listed? Find community provider plugins at https://clawhub.ai/plugins";

type KeepCurrentAuthChoice = typeof KEEP_CURRENT_AUTH_CHOICE;
type PromptAuthChoiceResult = AuthChoice | KeepCurrentAuthChoice;
type AuthChoiceOrBack = PromptAuthChoiceResult | typeof BACK_VALUE;
type PromptAuthChoiceGroupedParams = Parameters<typeof buildAuthChoiceGroups>[0] & {
  prompter: WizardPrompter;
  allowedChoices?: ReadonlySet<string>;
  additionalGroups?: readonly AuthChoiceGroup[];
  allowKeepCurrentProvider?: boolean;
  expiredSignInProviderIds?: ReadonlySet<string>;
};

export function isKeepCurrentAuthChoice(value: unknown): value is KeepCurrentAuthChoice {
  return value === KEEP_CURRENT_AUTH_CHOICE;
}

function resolveConfiguredProvider(modelRef: string | undefined): string | undefined {
  const slashIndex = modelRef?.indexOf("/") ?? -1;
  if (!modelRef || slashIndex <= 0) {
    return undefined;
  }
  const provider = normalizeProviderId(modelRef.slice(0, slashIndex));
  return provider || undefined;
}

function groupMatchesProvider(group: AuthChoiceGroup, provider: string | undefined): boolean {
  if (!provider) {
    return false;
  }
  const candidates = [group.value, ...(group.providerIds ?? [])];
  return candidates.some((candidate) => normalizeProviderId(candidate) === provider);
}

export function promptAuthChoiceGrouped(
  params: PromptAuthChoiceGroupedParams & { allowKeepCurrentProvider: true },
): Promise<PromptAuthChoiceResult>;
export function promptAuthChoiceGrouped(params: PromptAuthChoiceGroupedParams): Promise<AuthChoice>;
export async function promptAuthChoiceGrouped(
  params: PromptAuthChoiceGroupedParams,
): Promise<PromptAuthChoiceResult> {
  const { groups, skipOption } = buildAuthChoiceGroups(params);
  const filteredGroups = params.allowedChoices
    ? groups.map((group) => ({
        ...group,
        options: group.options.filter((option) => params.allowedChoices?.has(option.value)),
      }))
    : groups;
  const availableBuiltInGroups = filteredGroups.filter((group) => group.options.length > 0);
  const additionalGroups = (params.additionalGroups ?? []).filter(
    (group) => group.options.length > 0,
  );
  const availableGroups = [...availableBuiltInGroups, ...additionalGroups];
  const isDetectedGroup = (group: AuthChoiceGroup) =>
    [...(params.detectedProviderIds ?? [])].some((provider) =>
      groupMatchesProvider(group, provider),
    );
  const detectedBuiltInGroups = availableBuiltInGroups
    .filter(isDetectedGroup)
    .toSorted(compareAuthChoiceGroups);
  const featuredGroups = [
    ...additionalGroups,
    ...detectedBuiltInGroups,
    ...availableBuiltInGroups
      .filter((group) => !isDetectedGroup(group) && isFeaturedAuthChoiceGroup(group))
      .toSorted(compareAuthChoiceGroups),
  ];
  const searchGroups = availableGroups.toSorted(compareAuthChoiceGroups);
  const hasMoreGroups = availableGroups.length > featuredGroups.length;
  const configuredModelRef = resolveAgentModelPrimaryValue(params.config?.agents?.defaults?.model);
  const configuredProvider = params.allowKeepCurrentProvider
    ? resolveConfiguredProvider(configuredModelRef)
    : undefined;
  const configuredSignInExpired =
    configuredProvider !== undefined &&
    params.expiredSignInProviderIds?.has(configuredProvider) === true;

  const pickMethod = async (group: AuthChoiceGroup): Promise<AuthChoiceOrBack> => {
    const keepCurrentOption = groupMatchesProvider(group, configuredProvider)
      ? ({
          value: KEEP_CURRENT_AUTH_CHOICE,
          label: "Keep current config",
          ...(configuredModelRef ? { hint: `Keep ${configuredModelRef}` } : {}),
        } satisfies WizardSelectOption<KeepCurrentAuthChoice>)
      : undefined;
    if (group.options.length === 1 && !keepCurrentOption) {
      return expectDefined(group.options[0], "options entry at 0").value;
    }
    const keepOptions = keepCurrentOption ? [keepCurrentOption] : [];
    return await params.prompter.select({
      message: group.methodMessage ?? `${group.label} auth method`,
      options: [
        ...(configuredSignInExpired ? [] : keepOptions),
        ...group.options,
        ...(configuredSignInExpired ? keepOptions : []),
        { value: BACK_VALUE, label: "Back" },
      ],
    });
  };

  const hasFeaturedGroups = featuredGroups.length > 0;
  let showingMore = false;
  while (true) {
    const searchable = showingMore || !hasFeaturedGroups;
    const pageGroups = searchable ? searchGroups : featuredGroups;
    const options: WizardSelectOption[] = pageGroups.map((group) => {
      const configured = groupMatchesProvider(group, configuredProvider);
      const detected = [...(params.detectedProviderIds ?? [])].some((provider) =>
        groupMatchesProvider(group, provider),
      );
      const statuses = [
        ...(detected ? ["detected"] : []),
        ...(configured
          ? [configuredSignInExpired ? "sign-in expired" : "currently configured"]
          : []),
      ];
      return {
        value: group.value,
        label: statuses.length > 0 ? `${group.label} (${statuses.join(", ")})` : group.label,
        hint: group.hint,
      };
    });
    if (showingMore) {
      options.push({ value: BACK_VALUE, label: "Back" });
    } else {
      if (hasFeaturedGroups && hasMoreGroups) {
        options.push({ value: MORE_VALUE, label: "More…" });
      }
      if (skipOption) {
        options.push({ value: skipOption.value, label: skipOption.label });
      }
    }
    const selection = await params.prompter.select({
      message: searchable ? PROVIDER_SEARCH_MESSAGE : "Model/auth provider",
      options,
      ...(searchable ? { searchable: true } : {}),
    });
    if (showingMore && selection === BACK_VALUE) {
      showingMore = false;
      continue;
    }
    if (!showingMore && selection === "skip") {
      return "skip";
    }
    if (!showingMore && hasFeaturedGroups && selection === MORE_VALUE) {
      showingMore = true;
      continue;
    }
    const group = availableGroups.findLast((candidate) => candidate.value === selection);
    if (!group || group.options.length === 0) {
      if (!showingMore) {
        await params.prompter.note(
          "No auth methods available for that provider.",
          "Model/auth choice",
        );
      }
      continue;
    }
    const method = await pickMethod(group);
    if (method !== BACK_VALUE) {
      return method;
    }
  }
}
