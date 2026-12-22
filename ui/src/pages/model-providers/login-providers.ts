import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import type {
  ModelAuthStatusResult,
  ModelCatalogEntry,
  ProviderLoginOption,
  SystemAgentSetupDetectResult,
} from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { providerDisplayLabel } from "../../components/provider-icon-data.ts";
import { t } from "../../i18n/index.ts";
import { registerModelSetupEnglish } from "../../i18n/locales/en-model-setup.ts";
import { resolveAgentConfig, resolveModelPrimary } from "../../lib/agents/display.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";

registerModelSetupEnglish();

export type ModelProviderLoginOptions = {
  getScope: () => {
    context: ApplicationContext;
    agentId: string | null;
    connectionEpoch: number;
    authStatus?: ModelAuthStatusResult | null;
  };
  canStart: () => boolean;
  canContinue: () => boolean;
  refresh: (providerId?: string) => Promise<unknown>;
  onDiscover?: () => void;
  onApiKey?: (provider: string) => void;
  getManualProviders?: () => SystemAgentSetupDetectResult["manualProviders"];
  onManualProvider?: (authChoice: string) => void;
};

type LoginChoice = Omit<ProviderLoginOption, "kind"> & {
  kind: ProviderLoginOption["kind"] | "setup-secret";
  authProvider: string;
};

type LoginProvider = {
  id: string;
  label: string;
  choices: LoginChoice[];
  authProviders: string[];
  apiKeyProvider?: string;
  apiKeyLabel?: string;
};

export function buildLoginProviders({
  providers,
  authStatus,
  allowQuickApiKey,
  oauthOnly = false,
  manualProviders,
}: {
  providers?: string[];
  authStatus?: ModelAuthStatusResult | null;
  allowQuickApiKey: boolean;
  oauthOnly?: boolean;
  manualProviders?: SystemAgentSetupDetectResult["manualProviders"];
}): LoginProvider[] {
  const groups = new Map<string, LoginProvider>();
  const choices = new Set<string>();
  const ensureGroup = (id: string, authProvider: string) => {
    const group: LoginProvider = groups.get(id) ?? {
      id,
      label: "",
      choices: [],
      authProviders: [],
    };
    if (!group.authProviders.includes(authProvider)) {
      group.authProviders.push(authProvider);
    }
    groups.set(id, group);
    return group;
  };
  for (const capability of authStatus?.providerCapabilities ?? []) {
    if (providers && !providers.includes(capability.provider)) {
      continue;
    }
    const loginOptions = capability.loginOptions ?? [];
    for (const option of loginOptions) {
      if (oauthOnly && option.kind === "secret") {
        continue;
      }
      const group = ensureGroup(option.brandId, capability.provider);
      group.label ||= option.groupLabel?.trim() ?? "";
      if (!choices.has(option.id)) {
        choices.add(option.id);
        group.choices.push({ ...option, authProvider: capability.provider });
      }
    }
    // Quick-key support is independent of wizard choices. Keep the exact
    // capability owner for the key form even when its login brand is an alias.
    if (!oauthOnly && capability.quickApiKeySetup && allowQuickApiKey) {
      const brands = loginOptions.length
        ? loginOptions.map((option) => option.brandId)
        : [capability.provider];
      for (const id of new Set(brands)) {
        const group = ensureGroup(id, capability.provider);
        if (!group.apiKeyProvider) {
          group.apiKeyProvider = capability.provider;
          group.apiKeyLabel = capability.quickApiKeyLabel;
        }
      }
    }
  }
  for (const option of oauthOnly ? [] : (manualProviders ?? [])) {
    const id = option.brandId ?? option.id;
    if (choices.has(option.id) || (providers && !providers.includes(id))) {
      continue;
    }
    const group = ensureGroup(id, id);
    group.label ||= option.groupLabel?.trim() || option.label;
    const duplicateLabel = group.choices.some((choice) => choice.label === option.label);
    group.choices.push({
      ...option,
      brandId: id,
      authProvider: id,
      kind: "setup-secret",
      featured: false,
      ...(duplicateLabel
        ? {
            label: t("modelSetup.manual.accessValueFor", { provider: option.label }),
            hint: t("modelSetup.manual.accessValuePlaceholder"),
          }
        : {}),
    });
    choices.add(option.id);
  }
  for (const group of groups.values()) {
    group.label ||= providerDisplayLabel(group.id);
  }
  return [...groups.values()].toSorted(
    (a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
  );
}

export function resolveLoginSelection(
  config: Record<string, unknown> | null,
  agentId: string | null,
  authStatus?: ModelAuthStatusResult | null,
) {
  const { entry, defaults } = resolveAgentConfig(config, agentId ?? "");
  const modelRef = resolveModelPrimary(entry?.model) ?? resolveModelPrimary(defaults?.model);
  if (!modelRef || !authStatus?.ts || authStatus.unavailable) {
    return { modelRef, missing: null };
  }
  const { model, profile } = splitTrailingAuthProfile(modelRef);
  const slash = model.indexOf("/");
  if (
    !profile ||
    slash < 1 ||
    authStatus.providers.some((provider) =>
      provider.profiles.some((candidate) => candidate.profileId === profile),
    )
  ) {
    return { modelRef, missing: null };
  }
  const modelProvider = normalizeProviderId(model.slice(0, slash));
  const authProvider =
    authStatus.providers.find(
      (provider) => normalizeProviderId(provider.provider) === modelProvider,
    )?.authProvider ?? modelProvider;
  return {
    modelRef,
    missing: { model, provider: canonicalModelAuthProviderId(modelProvider), authProvider },
  };
}

export function selectLoginCompletionModel(
  models: readonly ModelCatalogEntry[],
  selected: ModelCatalogEntry | undefined,
  authProviderId: string | undefined,
  verifiedModelRef: string | undefined,
) {
  const available = (model: ModelCatalogEntry) =>
    canonicalModelAuthProviderId(model.provider) === authProviderId &&
    model.available === true &&
    model.manualSelectionAllowed !== false;
  return selected
    ? (models.find((model) => model.provider === selected.provider && model.id === selected.id) ??
        selected)
    : (models.find((model) => available(model) && model.recommended === true) ??
        models.find(
          (model) => available(model) && `${model.provider}/${model.id}` === verifiedModelRef,
        ));
}
