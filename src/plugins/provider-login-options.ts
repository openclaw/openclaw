import { resolveProviderIdForAuth } from "../agents/provider-auth-aliases.js";
import { resolveProviderDisplayName } from "../agents/provider-display-name.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  supportsSetupManualSecret,
  supportsSetupTextInference,
} from "../system-agent/setup-inference-auth-options.js";
import { normalizePluginsConfig } from "./config-state.js";
import { loadManifestMetadataSnapshot } from "./manifest-contract-eligibility.js";
import { passesManifestOwnerBasePolicy } from "./manifest-owner-policy.js";
import type { OfficialExternalProviderAuthChoice } from "./official-external-plugin-catalog.js";
import { normalizePluginProviderBaseUrl } from "./plugin-metadata-provider-facts.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import { compareProviderAuthChoiceGroups } from "./provider-auth-choice-order.js";
import {
  isProviderAuthChoicePlatformSupported,
  resolveManifestDeclaredProviderAuthChoices,
  resolveManifestProviderAuthChoices,
  type ProviderAuthChoiceMetadata,
} from "./provider-auth-choices.js";
import { resolveConfiguredProviderCatalogBaseUrl } from "./provider-config-owner.js";
import { groupPluginRecords } from "./record-groups.js";

export type ProviderLoginOption = {
  id: string;
  pluginId?: string;
  brandId: string;
  label: string;
  hint?: string;
  groupLabel?: string;
  icon?: string;
  website?: string;
  docsUrl?: string;
  kind: "oauth" | "device-code" | "secret";
  featured: boolean;
  free?: true;
  requiresSetup?: true;
};
export type ProviderChannelLoginChoice = {
  choiceId: string;
  pluginId: string;
  providerId: string;
  methodId: string;
  label: string;
  providerLabel: string;
  command: string;
  mode: "chat" | "secret" | "setup" | "sign-in";
  appGuidedDiscovery?: true;
  appSetupWizardOnly?: true;
  quickApiKeySetup?: true;
};
export type ProviderOAuthLoginGroup = { pluginId: string; providerId: string; label: string };
export type ProviderChannelLoginResolution =
  | { status: "resolved"; choice: ProviderChannelLoginChoice }
  | { status: "providers"; providers: ProviderOAuthLoginGroup[] }
  | { status: "ambiguous" | "unsupported"; choices: ProviderChannelLoginChoice[] };

function isEligible(
  choice: Pick<
    OfficialExternalProviderAuthChoice,
    "choiceId" | "assistantVisibility" | "onboardingScopes"
  >,
): boolean {
  return (
    Boolean(choice.choiceId?.trim()) &&
    choice.assistantVisibility !== "manual-only" &&
    choice.assistantVisibility !== "detected-only" &&
    (!choice.onboardingScopes || choice.onboardingScopes.includes("text-inference"))
  );
}

export function isInstallableProviderLoginChoice(
  choice: OfficialExternalProviderAuthChoice,
): boolean {
  return (
    isEligible(choice) &&
    Boolean(choice.method?.trim() && choice.choiceLabel?.trim()) &&
    isProviderAuthChoicePlatformSupported(choice.platforms)
  );
}

function loginKind(choice: ProviderAuthChoiceMetadata): ProviderLoginOption["kind"] | undefined {
  if (
    !isEligible(choice) ||
    choice.appGuidedDiscovery ||
    (choice.credentialOnly !== true && !choice.appGuidedAuth)
  ) {
    return undefined;
  }
  return choice.appGuidedAuth ?? (choice.appGuidedSecret ? "secret" : undefined);
}

export function matchesProviderLoginMethod(
  choice: Pick<ProviderAuthChoiceMetadata, "methodId" | "appGuidedAuth">,
  method: string,
): boolean {
  return (
    choice.methodId.toLowerCase() === method ||
    (method === "device-code" && choice.appGuidedAuth === "device-code")
  );
}

export function isProviderLoginChoiceStartable(choice: ProviderAuthChoiceMetadata): boolean {
  return loginKind(choice) !== undefined;
}

export function hasProviderModelSignIn(
  params: NonNullable<Parameters<typeof resolveManifestDeclaredProviderAuthChoices>[0]> & {
    pluginId: string;
    metadataSnapshot: PluginMetadataSnapshot;
  },
): boolean {
  const { pluginId, ...lookup } = params;
  const { providers, modelCatalogProviders } = lookup.metadataSnapshot.owners;
  return resolveManifestDeclaredProviderAuthChoices(lookup).some(
    (choice) =>
      choice.pluginId === pluginId &&
      // Only setup starts free, so it does not make the plugin's own sign-in available.
      !choice.onboardingFree &&
      (providers.has(choice.providerId) || modelCatalogProviders.has(choice.providerId)) &&
      isProviderLoginChoiceStartable(choice),
  );
}

export function isProviderCliLoginChoiceStartable(choice: ProviderAuthChoiceMetadata): boolean {
  // A login command only saves a connection, so a free start there would leave the old model active.
  return (
    !choice.onboardingFree &&
    (isProviderLoginChoiceStartable(choice) ||
      (isEligible(choice) && choice.methodId === "api-key" && choice.appGuidedSecret === true))
  );
}

export function createSetupOnlyLoginError(choice: ProviderAuthChoiceMetadata): Error {
  return new Error(
    `${choice.choiceLabel} can only be started from setup, which also selects the free model. Run ${formatCliCommand(`openclaw onboard --auth-choice ${choice.choiceId}`)}.`,
  );
}

type LoginGroup = { id: string; label: string };

export function sortProvidersForLogin<T extends LoginGroup>(
  providers: readonly T[],
  { config, workspaceDir }: { config?: OpenClawConfig; workspaceDir?: string },
): T[] {
  const groups = new Map<string, LoginGroup>();
  for (const choice of resolveManifestDeclaredProviderAuthChoices({
    config,
    workspaceDir,
    includeUntrustedWorkspacePlugins: false,
  })) {
    if (choice.groupId) {
      const group = { id: choice.groupId, label: choice.groupLabel ?? choice.groupId };
      const existing = groups.get(choice.providerId);
      if (!existing || compareProviderAuthChoiceGroups(group, existing) < 0) {
        groups.set(choice.providerId, group);
      }
    }
  }
  return providers.toSorted(
    (a, b) =>
      compareProviderAuthChoiceGroups(groups.get(a.id) ?? a, groups.get(b.id) ?? b) ||
      a.label.localeCompare(b.label) ||
      a.id.localeCompare(b.id),
  );
}

export function sortProviderLoginChoices(
  choices: readonly ProviderAuthChoiceMetadata[],
): ProviderAuthChoiceMetadata[] {
  const labels = new Map<string, string>();
  for (const choice of choices) {
    if (choice.groupLabel) {
      const id = choice.groupId ?? choice.providerId;
      const existing = labels.get(id);
      if (!existing || choice.groupLabel.localeCompare(existing) < 0) {
        labels.set(id, choice.groupLabel);
      }
    }
  }
  const group = (choice: ProviderAuthChoiceMetadata): LoginGroup => {
    const id = choice.groupId ?? choice.providerId;
    return { id, label: labels.get(id) ?? id };
  };
  return choices.toSorted(
    (a, b) =>
      compareProviderAuthChoiceGroups(group(a), group(b)) ||
      (a.assistantPriority ?? 0) - (b.assistantPriority ?? 0) ||
      Number(b.onboardingFeatured === true) - Number(a.onboardingFeatured === true) ||
      a.choiceLabel.localeCompare(b.choiceLabel, "en") ||
      a.choiceId.localeCompare(b.choiceId),
  );
}

function isSetupKey(choice: ProviderAuthChoiceMetadata) {
  return (
    isEligible(choice) &&
    choice.appGuidedSecret &&
    !choice.credentialOnly &&
    !choice.appGuidedDiscovery &&
    !choice.appGuidedAuth
  );
}

export function groupedApiKeyChoices(choices: readonly ProviderAuthChoiceMetadata[]) {
  const keys = choices.filter((choice) => choice.groupId && isSetupKey(choice));
  const groups = groupPluginRecords(keys, (key) => JSON.stringify([key.pluginId, key.groupId]));
  return new Set(
    [...groups.values()].flatMap((group) => {
      const providers = groupPluginRecords(group, (key) => key.providerId);
      const quickKeys = [...providers.values()].filter((methods) =>
        methods.some((method) => method.methodId === "api-key"),
      );
      return quickKeys.length > 1 ? quickKeys.filter((methods) => methods.length > 1).flat() : [];
    }),
  );
}

function listProviderLoginOptions(
  choices: readonly ProviderAuthChoiceMetadata[],
): ProviderLoginOption[] {
  const setupKeys = groupedApiKeyChoices(choices);
  return sortProviderLoginChoices(choices.filter(isEligible)).flatMap(
    (choice): ProviderLoginOption[] => {
      const kind = setupKeys.has(choice) ? "secret" : loginKind(choice);
      if (!kind) {
        return [];
      }
      return [
        {
          id: formatProviderLoginChoiceRef(choice),
          pluginId: choice.pluginId,
          brandId: choice.providerId,
          label: choice.choiceLabel,
          hint: choice.choiceHint,
          groupLabel: choice.groupLabel,
          icon: choice.icon,
          website: choice.website,
          docsUrl: choice.docsUrl,
          kind,
          featured: choice.onboardingFeatured === true,
          ...(choice.onboardingFree ? { free: true as const } : {}),
          ...(choice.credentialOnly !== true ? { requiresSetup: true as const } : {}),
        },
      ];
    },
  );
}

export function formatProviderLoginChoiceRef(
  choice: Pick<ProviderChannelLoginChoice, "pluginId" | "choiceId">,
): string {
  return `${encodeURIComponent(choice.pluginId)}/${encodeURIComponent(choice.choiceId)}`;
}

export function formatProviderOAuthLoginRef(
  provider: Pick<ProviderOAuthLoginGroup, "pluginId" | "providerId">,
): string {
  return `oauth/${encodeURIComponent(provider.pluginId)}/${encodeURIComponent(provider.providerId)}`;
}

export function usesProviderSetupWizard(choice: ProviderChannelLoginChoice): boolean {
  return Boolean(choice.appGuidedDiscovery || choice.appSetupWizardOnly);
}

export const PROVIDER_ROW_LOGIN_CONTROLS =
  "On the provider row, choose Connect if shown, or Add account to see sign-in options.";
export const PROVIDER_LOGIN_CONTROLS = `Open Settings → Models and select Connect on the provider’s card in the catalog. ${PROVIDER_ROW_LOGIN_CONTROLS}`;

export function formatProviderLoginControlUiHandoff(choice: ProviderChannelLoginChoice): string {
  if (usesProviderSetupWizard(choice)) {
    return `In the OpenClaw app, open Settings → Models → Find local models, then choose “${choice.label}”.`;
  }
  const reason =
    choice.mode === "secret"
      ? "needs secure input that chat must not store"
      : choice.mode === "setup"
        ? "needs provider setup"
        : "needs provider sign-in";
  return `${choice.label} ${reason}. ${PROVIDER_LOGIN_CONTROLS}`;
}

function normalizeInput(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/_/gu, "-");
}

export type ModelProviderCapability = {
  provider: string;
  apiKeySupported: boolean;
  quickApiKeySetup: boolean;
  quickApiKeyGroupLabel?: string;
  quickApiKeyLabel?: string;
  groupId?: string;
  featured?: true;
  loginOptions?: ProviderLoginOption[];
  /** Setup only: clients explain its limits first and check a reply. Sign-in lists leave it out. */
  freeStart?: ProviderLoginOption;
};

export function resolveModelProviderCapabilities(
  params: {
    config?: OpenClawConfig;
    metadataSnapshot?: PluginMetadataSnapshot;
    workspaceDir?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  const lookup = {
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env ?? process.env,
    metadataSnapshot: params.metadataSnapshot ?? loadManifestMetadataSnapshot(params),
    includeUntrustedWorkspacePlugins: false,
  };
  const resolveProvider = (provider: string) => resolveProviderIdForAuth(provider, lookup);
  const normalizedConfig = normalizePluginsConfig(params.config?.plugins);
  const { providers, modelCatalogProviders } = lookup.metadataSnapshot.owners;
  const modelProviders = new Set(
    [...providers.keys(), ...modelCatalogProviders.keys()].map(resolveProvider),
  );
  const quickChoices = new Set<string>();
  const capabilities = new Map<string, ModelProviderCapability>();
  const loginChoices = resolveManifestDeclaredProviderAuthChoices({
    ...lookup,
    includeWorkspacePlugins: false,
  });
  const loginOptions = groupPluginRecords(listProviderLoginOptions(loginChoices), (option) =>
    resolveProvider(option.brandId),
  );
  for (const choice of resolveManifestProviderAuthChoices(lookup)) {
    const provider = resolveProvider(choice.providerId);
    if (!modelProviders.has(provider) || !supportsSetupTextInference(choice.onboardingScopes)) {
      continue;
    }
    const current = capabilities.get(provider);
    const apiKeySupported = choice.methodId === "api-key";
    const declared = loginOptions.get(provider) ?? [];
    const freeStart = declared.find((option) => option.free);
    const options = declared.filter((option) => !option.free);
    const hasKeyChoices = options.some(
      (option) => option.kind === "secret" && option.requiresSetup,
    );
    const configured =
      hasKeyChoices && resolveConfiguredProviderCatalogBaseUrl(params.config, provider);
    const quickApiKeySetup =
      apiKeySupported &&
      supportsSetupManualSecret(choice) &&
      passesManifestOwnerBasePolicy({ plugin: { id: choice.pluginId }, normalizedConfig }) &&
      (!hasKeyChoices || Boolean(configured));
    if (quickApiKeySetup && !hasKeyChoices) {
      quickChoices.add(formatProviderLoginChoiceRef(choice));
    }
    const quickApiKeyGroupLabel =
      current?.quickApiKeyGroupLabel ?? (quickApiKeySetup ? choice.groupLabel : undefined);
    const quickApiKeyLabel =
      current?.quickApiKeyLabel ??
      (quickApiKeySetup && !hasKeyChoices ? choice.choiceLabel : undefined);
    const groupId = current?.groupId ?? choice.groupId?.trim();
    const providerLoginOptions = configured
      ? options.filter((option) => option.kind !== "secret" || !option.requiresSetup)
      : options;
    capabilities.set(provider, {
      provider,
      apiKeySupported: current?.apiKeySupported === true || apiKeySupported,
      quickApiKeySetup: current?.quickApiKeySetup === true || quickApiKeySetup,
      ...(quickApiKeyGroupLabel ? { quickApiKeyGroupLabel } : {}),
      ...(quickApiKeyLabel ? { quickApiKeyLabel } : {}),
      ...(groupId ? { groupId } : {}),
      ...(current?.featured || choice.onboardingFeatured === true ? { featured: true } : {}),
      ...(providerLoginOptions.length > 0 ? { loginOptions: providerLoginOptions } : {}),
      ...(freeStart ? { freeStart } : {}),
    });
  }
  return {
    capabilities: [...capabilities.values()].toSorted((a, b) =>
      a.provider.localeCompare(b.provider),
    ),
    resolveProvider,
    setupSurface(choice: ProviderAuthChoiceMetadata) {
      const id = formatProviderLoginChoiceRef(choice);
      const provider = resolveProvider(choice.providerId);
      const capability = capabilities.get(provider);
      if (quickChoices.has(id)) {
        const configured = resolveConfiguredProviderCatalogBaseUrl(params.config, provider);
        if (
          configured &&
          isSetupKey(choice) &&
          choice.optionKey &&
          loginChoices.some(
            (other) =>
              other.pluginId === choice.pluginId &&
              other.providerId === choice.providerId &&
              other.methodId !== choice.methodId &&
              other.optionKey === choice.optionKey &&
              isSetupKey(other),
          )
        ) {
          const catalog = lookup.metadataSnapshot.byPluginId.get(choice.pluginId)?.modelCatalog;
          const baseUrl = catalog?.providers?.[choice.providerId]?.baseUrl;
          const current = normalizePluginProviderBaseUrl(configured);
          if (!baseUrl || !current || current !== normalizePluginProviderBaseUrl(baseUrl)) {
            return "configured";
          }
        }
        return "quick-key";
      }
      if (capability?.loginOptions?.some((option) => option.id === id)) {
        return "connect";
      }
      return capability?.quickApiKeySetup &&
        loginOptions.get(provider)?.some((option) => option.id === id && option.requiresSetup)
        ? "configured"
        : "wizard";
    },
  };
}

function projectChannelChoice(
  choice: ProviderAuthChoiceMetadata,
  params?: Parameters<typeof resolveManifestDeclaredProviderAuthChoices>[0],
): ProviderChannelLoginChoice {
  const kind =
    choice.credentialOnly === true || choice.channelLogin ? loginKind(choice) : undefined;
  const mode =
    choice.channelLogin && kind && choice.appGuidedAuth
      ? "chat"
      : kind === "secret"
        ? "secret"
        : kind
          ? "sign-in"
          : "setup";
  const name = resolveProviderDisplayName(choice.providerId, {
    config: params?.config,
    owners: params?.metadataSnapshot?.owners,
    fallbackName: choice.groupLabel,
  });
  return {
    choiceId: choice.choiceId,
    pluginId: choice.pluginId,
    providerId: choice.providerId,
    methodId: choice.methodId,
    label: choice.choiceLabel,
    providerLabel: name,
    command: formatProviderLoginChoiceRef(choice),
    mode,
    ...(choice.appGuidedDiscovery === true ? { appGuidedDiscovery: true as const } : {}),
  };
}

export function resolveProviderChannelLoginChoice(
  input: string | undefined,
  params?: Parameters<typeof resolveManifestDeclaredProviderAuthChoices>[0] & {
    fallbackProviderId?: string;
    fallbackPluginId?: string;
    providerOnly?: boolean;
  },
  purpose?: "handoff" | "model-setup",
): ProviderChannelLoginResolution {
  // A free start selects the first model during setup; chat login only saves a connection.
  const metadata = resolveManifestDeclaredProviderAuthChoices(params).filter(
    (choice) => isEligible(choice) && !choice.onboardingFree,
  );
  const raw = input?.trim() ?? "";
  const normalized = normalizeInput(input);
  const family = (choice: ProviderAuthChoiceMetadata): ProviderOAuthLoginGroup => ({
    pluginId: choice.pluginId,
    providerId: choice.groupId ?? choice.providerId,
    label: choice.groupLabel ?? choice.choiceLabel,
  });
  if (!normalized) {
    const providers = new Map<string, ProviderOAuthLoginGroup>();
    for (const choice of metadata) {
      if (choice.appGuidedAuth) {
        const group = family(choice);
        providers.set(formatProviderOAuthLoginRef(group), group);
      }
    }
    return {
      status: "providers",
      // oxlint-disable-next-line unicorn/no-array-sort -- The spread creates a private array.
      providers: [...providers.values()].sort(
        (a, b) =>
          a.label.localeCompare(b.label, "en") ||
          formatProviderOAuthLoginRef(a).localeCompare(formatProviderOAuthLoginRef(b)),
      ),
    };
  }
  const project = (choice: ProviderAuthChoiceMetadata) => projectChannelChoice(choice, params);
  const select = (
    matches: ProviderAuthChoiceMetadata[],
    byProvider = false,
  ): ProviderChannelLoginResolution => {
    let capabilities: ReturnType<typeof resolveModelProviderCapabilities> | undefined;
    const choices = matches.flatMap((match) => {
      const choice = project(match);
      const needsSetup = choice.mode === "setup" && !choice.appGuidedDiscovery;
      const setupKey =
        purpose === "model-setup" && !choice.appGuidedDiscovery && match.appGuidedSecret;
      if (purpose && (needsSetup || setupKey)) {
        capabilities ??= resolveModelProviderCapabilities(params);
        const surface = capabilities.setupSurface(match);
        if (setupKey && byProvider && surface === "configured") {
          if (choice.methodId !== "api-key") {
            return [];
          }
          choice.label = `${choice.providerLabel} API key for the existing endpoint`;
          choice.quickApiKeySetup = true;
        } else if (setupKey && surface === "quick-key") {
          choice.quickApiKeySetup = true;
        } else if (needsSetup && (surface === "wizard" || surface === "configured")) {
          choice.appSetupWizardOnly = true;
        }
      }
      return choice;
    });
    if (!choices.length) {
      return { status: "unsupported", choices: metadata.map(project) };
    }
    return choices.length === 1
      ? { status: "resolved", choice: choices[0]! }
      : { status: "ambiguous", choices };
  };
  if (raw.includes("/")) {
    const matches = metadata.filter(
      (choice) =>
        formatProviderLoginChoiceRef(choice) === raw ||
        (choice.appGuidedAuth !== undefined && formatProviderOAuthLoginRef(family(choice)) === raw),
    );
    return select(matches);
  }
  if (purpose === "model-setup") {
    const id = raw.toLowerCase();
    const providers = metadata.filter((choice) => choice.providerId.toLowerCase() === id);
    if (providers.length) {
      const owners = new Set(providers.map((choice) => choice.pluginId));
      return select(
        metadata.filter(
          (choice) =>
            providers.includes(choice) ||
            (owners.has(choice.pluginId) && choice.groupId?.toLowerCase() === id),
        ),
        true,
      );
    }
    if (!params?.providerOnly) {
      const methods = metadata.filter((choice) => choice.choiceId.toLowerCase() === id);
      if (methods.length) {
        return select(methods);
      }
    }
    const fallback = metadata.filter(
      (choice) =>
        choice.providerId === params?.fallbackProviderId &&
        (!params?.fallbackPluginId || choice.pluginId === params.fallbackPluginId),
    );
    const renamed = fallback.filter((choice) =>
      choice.deprecatedChoiceIds?.some((alias) => alias.toLowerCase() === id),
    );
    return renamed.length ? select(renamed) : select(fallback, true);
  }
  const groups = metadata.filter(
    (choice) =>
      normalizeInput(choice.groupId) === normalized ||
      normalizeInput(choice.providerId) === normalized,
  );
  if (groups.length > 1) {
    const chat = groups.filter((choice) => project(choice).mode === "chat");
    if (chat.length === 1 && groups.every((choice) => choice.pluginId === chat[0]!.pluginId)) {
      return select(chat);
    }
    return select(groups);
  }
  const exact = metadata.filter((choice) => normalizeInput(choice.choiceId) === normalized);
  if (exact.length) {
    return select(exact);
  }
  if (groups.length) {
    return select(groups);
  }
  const aliases = metadata.filter((choice) =>
    choice.channelLogin?.aliases?.some((alias) => normalizeInput(alias) === normalized),
  );
  return select(aliases);
}
