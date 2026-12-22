import { resolveProviderDisplayName } from "../agents/provider-display-name.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import { compareProviderAuthChoiceGroups } from "./provider-auth-choice-order.js";
import {
  resolveManifestDeclaredProviderAuthChoices,
  type ProviderAuthChoiceMetadata,
} from "./provider-auth-choices.js";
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
};
export type ProviderOAuthLoginGroup = { pluginId: string; providerId: string; label: string };
export type ProviderChannelLoginResolution =
  | { status: "resolved"; choice: ProviderChannelLoginChoice }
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

// Mirrors the reachability rules the "Connect a provider" catalog applies in
// model-provider-capabilities.ts + login-providers.ts. A setup method that fails
// both checks has no catalog entry, so pointing users there is a dead end.
function isShownInProviderCatalog(choice: ProviderAuthChoiceMetadata): boolean {
  return (
    loginKind(choice) !== undefined ||
    (choice.methodId === "api-key" && choice.appGuidedSecret === true)
  );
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
      (providers.has(choice.providerId) || modelCatalogProviders.has(choice.providerId)) &&
      isProviderLoginChoiceStartable(choice),
  );
}

export function isProviderCliLoginChoiceStartable(choice: ProviderAuthChoiceMetadata): boolean {
  return (
    isProviderLoginChoiceStartable(choice) ||
    (isEligible(choice) && choice.methodId === "api-key" && choice.appGuidedSecret === true)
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

export function groupedApiKeyChoices(choices: readonly ProviderAuthChoiceMetadata[]) {
  const keys = choices.filter(
    (choice) =>
      isEligible(choice) &&
      choice.groupId &&
      choice.appGuidedSecret &&
      !choice.credentialOnly &&
      !choice.appGuidedDiscovery &&
      !choice.appGuidedAuth,
  );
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

export function listProviderLoginOptions(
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

function normalizeInput(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/_/gu, "-");
}

function projectChannelChoice(
  choice: ProviderAuthChoiceMetadata,
  params?: Parameters<typeof resolveManifestDeclaredProviderAuthChoices>[0],
): ProviderChannelLoginChoice {
  const kind = choice.credentialOnly === true ? loginKind(choice) : undefined;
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
    ...(mode === "setup" && !isShownInProviderCatalog(choice)
      ? { appSetupWizardOnly: true as const }
      : {}),
  };
}

export function resolveProviderChannelLoginChoice(
  input: string | undefined,
  params?: Parameters<typeof resolveManifestDeclaredProviderAuthChoices>[0],
): ProviderChannelLoginResolution {
  const metadata = resolveManifestDeclaredProviderAuthChoices(params).filter(isEligible);
  const choices = metadata.map((choice) => projectChannelChoice(choice, params));
  const raw = input?.trim() ?? "";
  const normalized = normalizeInput(input);
  const select = (matches: ProviderAuthChoiceMetadata[]): ProviderChannelLoginResolution => {
    const projected = matches.map((choice) => projectChannelChoice(choice, params));
    return projected.length === 1
      ? { status: "resolved", choice: projected[0]! }
      : { status: "ambiguous", choices: projected };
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
