import { resolveProviderIdForAuth } from "../agents/provider-auth-aliases.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  supportsSetupManualSecret,
  supportsSetupTextInference,
} from "../system-agent/setup-inference-auth-options.js";
import { loadManifestMetadataSnapshot } from "./manifest-contract-eligibility.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import { compareProviderAuthChoiceGroups } from "./provider-auth-choice-order.js";
import {
  resolveManifestDeclaredProviderAuthChoices,
  resolveManifestProviderAuthChoices,
  type ProviderAuthChoiceMetadata,
} from "./provider-auth-choices.js";

export type ProviderLoginOption = {
  id: string;
  brandId: string;
  label: string;
  hint?: string;
  groupLabel?: string;
  icon?: string;
  website?: string;
  docsUrl?: string;
  kind: "oauth" | "device-code" | "secret";
  featured: boolean;
  /** This sign-in activates a provider runtime rather than only saving credentials. */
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
};
export type ProviderOAuthLoginGroup = { pluginId: string; providerId: string; label: string };
export type ProviderChannelLoginResolution =
  | {
      status: "resolved";
      choice: ProviderChannelLoginChoice;
      setupTarget?: "account" | "discovery";
    }
  | { status: "providers"; providers: ProviderOAuthLoginGroup[] }
  | { status: "ambiguous" | "unsupported"; choices: ProviderChannelLoginChoice[] };

function isEligible(choice: ProviderAuthChoiceMetadata): boolean {
  return (
    Boolean(choice.choiceId.trim()) &&
    choice.assistantVisibility !== "manual-only" &&
    choice.assistantVisibility !== "detected-only" &&
    (!choice.onboardingScopes || choice.onboardingScopes.includes("text-inference"))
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

export function isProviderLoginChoiceStartable(choice: ProviderAuthChoiceMetadata): boolean {
  return loginKind(choice) !== undefined;
}

/** CLI API-key logins use the same credential-only runner without changing UI discovery. */
export function isProviderCliLoginChoiceStartable(choice: ProviderAuthChoiceMetadata): boolean {
  return (
    isProviderLoginChoiceStartable(choice) ||
    (isEligible(choice) && choice.methodId === "api-key" && choice.appGuidedSecret === true)
  );
}

export function listProviderLoginOptions(
  choices: readonly ProviderAuthChoiceMetadata[],
): ProviderLoginOption[] {
  return (
    choices
      .filter(isEligible)
      // oxlint-disable-next-line unicorn/no-array-sort -- filter creates a private array.
      .sort(
        (a, b) =>
          compareProviderAuthChoiceGroups(
            { id: a.groupId ?? a.providerId, label: a.groupLabel ?? a.choiceLabel },
            { id: b.groupId ?? b.providerId, label: b.groupLabel ?? b.choiceLabel },
          ) ||
          (a.assistantPriority ?? 0) - (b.assistantPriority ?? 0) ||
          Number(b.onboardingFeatured === true) - Number(a.onboardingFeatured === true) ||
          a.choiceLabel.localeCompare(b.choiceLabel, "en") ||
          a.choiceId.localeCompare(b.choiceId),
      )
      .flatMap((choice): ProviderLoginOption[] => {
        const kind = loginKind(choice);
        if (!kind) {
          return [];
        }
        return [
          {
            id: formatProviderLoginChoiceRef(choice),
            brandId: choice.providerId,
            label: choice.choiceLabel,
            hint: choice.choiceHint,
            groupLabel: choice.groupLabel,
            icon: choice.icon,
            website: choice.website,
            docsUrl: choice.docsUrl,
            kind,
            featured: choice.onboardingFeatured === true,
            ...(choice.credentialOnly !== true ? { requiresSetup: true as const } : {}),
          },
        ];
      })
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

function normalizeInput(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/_/gu, "-");
}

function projectChannelChoice(choice: ProviderAuthChoiceMetadata): ProviderChannelLoginChoice {
  const kind = choice.credentialOnly === true ? loginKind(choice) : undefined;
  return {
    choiceId: choice.choiceId,
    pluginId: choice.pluginId,
    providerId: choice.providerId,
    methodId: choice.methodId,
    label: choice.choiceLabel,
    providerLabel: choice.groupLabel ?? choice.choiceLabel,
    command: formatProviderLoginChoiceRef(choice),
    mode:
      choice.channelLogin && kind && choice.appGuidedAuth
        ? "chat"
        : kind === "secret"
          ? "secret"
          : kind
            ? "sign-in"
            : "setup",
  };
}

export function resolveProviderChannelLoginChoice(
  input: string | undefined,
  params?: Parameters<typeof resolveManifestDeclaredProviderAuthChoices>[0],
  purpose?: "handoff",
): ProviderChannelLoginResolution {
  const metadata = resolveManifestDeclaredProviderAuthChoices(params).filter(isEligible);
  const choices = metadata.map(projectChannelChoice);
  const raw = input?.trim() ?? "";
  const normalized = normalizeInput(input);
  const select = (matches: ProviderAuthChoiceMetadata[]): ProviderChannelLoginResolution => {
    const projected = matches.map(projectChannelChoice);
    if (projected.length !== 1) {
      return { status: "ambiguous", choices: projected };
    }
    const choice = projected[0]!;
    if (purpose !== "handoff" || choice.mode !== "setup") {
      return { status: "resolved", choice };
    }
    const match = matches[0]!;
    const offered =
      !match.appGuidedDiscovery &&
      resolveModelProviderCapabilities({
        ...params,
        metadataSnapshot: params?.metadataSnapshot ?? loadManifestMetadataSnapshot(params ?? {}),
      }).offersChoice(match);
    return { status: "resolved", choice, setupTarget: offered ? "account" : "discovery" };
  };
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
  if (raw.includes("/")) {
    const matches = metadata.filter(
      (choice) =>
        formatProviderLoginChoiceRef(choice) === raw ||
        (choice.appGuidedAuth !== undefined && formatProviderOAuthLoginRef(family(choice)) === raw),
    );
    return matches.length ? select(matches) : { status: "unsupported", choices };
  }
  const groups = metadata.filter(
    (choice) =>
      normalizeInput(choice.groupId) === normalized ||
      normalizeInput(choice.providerId) === normalized,
  );
  if (groups.length > 1) {
    const chat = groups.filter((choice) => projectChannelChoice(choice).mode === "chat");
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
  return aliases.length ? select(aliases) : { status: "unsupported", choices };
}

export type ModelProviderCapability = {
  provider: string;
  apiKeySupported: boolean;
  quickApiKeySetup: boolean;
  quickApiKeyGroupLabel?: string;
  quickApiKeyLabel?: string;
  loginOptions?: ProviderLoginOption[];
};

export function resolveModelProviderCapabilities(params: {
  config?: OpenClawConfig;
  metadataSnapshot: PluginMetadataSnapshot;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): {
  capabilities: ModelProviderCapability[];
  offersChoice: (choice: ProviderAuthChoiceMetadata) => boolean;
  resolveProvider: (provider: string) => string;
} {
  const lookup = {
    ...params,
    env: params.env ?? process.env,
    includeUntrustedWorkspacePlugins: false,
  };
  const resolveProvider = (provider: string) => resolveProviderIdForAuth(provider, lookup);
  const { providers, modelCatalogProviders } = params.metadataSnapshot.owners;
  const modelProviders = new Set(
    [...providers.keys(), ...modelCatalogProviders.keys()].map(resolveProvider),
  );
  const quickChoices = new Set<string>();
  const capabilities = new Map<string, ModelProviderCapability>();
  const loginChoices = resolveManifestDeclaredProviderAuthChoices({
    ...lookup,
    includeWorkspacePlugins: false,
  });
  const loginOptions = listProviderLoginOptions(loginChoices);
  for (const choice of resolveManifestProviderAuthChoices(lookup)) {
    const provider = resolveProvider(choice.providerId);
    // Setup descriptors also include tools and media-only services, not just model accounts.
    if (!modelProviders.has(provider) || !supportsSetupTextInference(choice.onboardingScopes)) {
      continue;
    }
    const current = capabilities.get(provider);
    const apiKeySupported = choice.methodId === "api-key";
    const quickApiKeySetup = apiKeySupported && supportsSetupManualSecret(choice);
    if (quickApiKeySetup) {
      quickChoices.add(formatProviderLoginChoiceRef(choice));
    }
    const quickApiKeyGroupLabel =
      current?.quickApiKeyGroupLabel ?? (quickApiKeySetup ? choice.groupLabel : undefined);
    const quickApiKeyLabel =
      current?.quickApiKeyLabel ?? (quickApiKeySetup ? choice.choiceLabel : undefined);
    const providerLoginOptions = loginOptions.filter(
      (option) => resolveProvider(option.brandId) === provider,
    );
    capabilities.set(provider, {
      provider,
      apiKeySupported: current?.apiKeySupported === true || apiKeySupported,
      quickApiKeySetup: current?.quickApiKeySetup === true || quickApiKeySetup,
      ...(quickApiKeyGroupLabel ? { quickApiKeyGroupLabel } : {}),
      ...(quickApiKeyLabel ? { quickApiKeyLabel } : {}),
      ...(providerLoginOptions.length > 0 ? { loginOptions: providerLoginOptions } : {}),
    });
  }
  return {
    capabilities: [...capabilities.values()].toSorted((a, b) =>
      a.provider.localeCompare(b.provider),
    ),
    resolveProvider,
    offersChoice(choice) {
      const id = formatProviderLoginChoiceRef(choice);
      return (
        quickChoices.has(id) ||
        capabilities
          .get(resolveProvider(choice.providerId))
          ?.loginOptions?.some((option) => option.id === id) === true
      );
    },
  };
}
