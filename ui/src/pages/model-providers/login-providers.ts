import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import type { ModelAuthStatusResult, ProviderLoginOption } from "../../api/types.ts";
import {
  formatRawProviderLabel,
  providerDisplayLabel,
} from "../../components/provider-icon-data.ts";
import { t } from "../../i18n/index.ts";
import { registerModelSetupEnglish } from "../../i18n/locales/en-model-setup.ts";
import { resolveAgentModelPrimary } from "../../lib/agents/display.ts";
import { modelAccountLabel } from "../../lib/model-account-label.ts";
import {
  canonicalModelAuthProviderId,
  hasDirectAccountRecovery,
  needsAccountReconnect,
} from "../../lib/model-auth.ts";
import { buildModelProviderCards } from "./data.ts";
import { hasProviderAccounts } from "./profiles-view.tsx";

registerModelSetupEnglish();

export type LoginChoice = ProviderLoginOption & { authProvider: string };

export type LoginProvider = {
  id: string;
  label: string;
  choices: LoginChoice[];
  authProviders: string[];
  apiKeyProviders: string[];
  apiKeyLabel?: string;
  featured?: true;
};

export function buildLoginProviders({
  providers,
  pluginId,
  authStatus,
  allowQuickApiKey,
  oauthOnly,
}: {
  providers?: string[];
  pluginId?: string;
  authStatus?: ModelAuthStatusResult | null;
  allowQuickApiKey: boolean;
  oauthOnly?: boolean;
}): LoginProvider[] {
  const groups = new Map<string, LoginProvider>();
  const labels = new Map<string, Set<string>>();
  const choices = new Set<string>();
  const ensureGroup = (id: string, authProvider: string, label: string | undefined) => {
    const group: LoginProvider = groups.get(id) ?? {
      id,
      label: "",
      choices: [],
      authProviders: [],
      apiKeyProviders: [],
    };
    if (!group.authProviders.includes(authProvider)) {
      group.authProviders.push(authProvider);
    }
    const name = label?.trim();
    if (name) {
      labels.set(id, (labels.get(id) ?? new Set()).add(name));
    }
    groups.set(id, group);
    return group;
  };
  for (const capability of authStatus?.providerCapabilities ?? []) {
    if (providers && !providers.includes(capability.provider)) {
      continue;
    }
    const groupId = capability.groupId?.trim();
    const loginOptions = capability.loginOptions ?? [];
    for (const option of loginOptions) {
      if ((pluginId && option.pluginId !== pluginId) || (oauthOnly && option.kind === "secret")) {
        continue;
      }
      const group = ensureGroup(groupId || option.brandId, capability.provider, option.groupLabel);
      if (!choices.has(option.id)) {
        choices.add(option.id);
        group.choices.push({ ...option, authProvider: capability.provider });
      }
    }
    const brands = new Set(
      loginOptions.length && !groupId
        ? loginOptions.map((option) => option.brandId)
        : [groupId || capability.provider],
    );
    if (!oauthOnly && !pluginId && capability.quickApiKeySetup && allowQuickApiKey) {
      for (const id of brands) {
        const group = ensureGroup(id, capability.provider, capability.quickApiKeyGroupLabel);
        if (!group.apiKeyProviders.includes(capability.provider)) {
          group.apiKeyProviders.push(capability.provider);
          group.apiKeyLabel ??= capability.quickApiKeyLabel;
        }
      }
    }
    for (const id of brands) {
      const group = groups.get(id);
      if (group && (capability.featured || group.choices.some((choice) => choice.featured))) {
        group.featured = true;
      }
    }
  }
  for (const group of groups.values()) {
    const entry = directEntry(group);
    if (entry && "apiKeyProvider" in entry && entry.apiKeyProvider !== group.id) {
      const name = providerDisplayLabel(entry.apiKeyProvider);
      if (name !== entry.apiKeyProvider) {
        group.label = name;
        continue;
      }
    }
    const names = labels.get(group.id);
    group.label =
      names?.size === 1
        ? [...names][0]!
        : group.authProviders.length > 1
          ? formatRawProviderLabel(group.id)
          : providerDisplayLabel(group.id);
  }
  return [...groups.values()].toSorted(
    (a, b) =>
      Number(b.choices.some((choice) => choice.kind !== "secret")) -
        Number(a.choices.some((choice) => choice.kind !== "secret")) ||
      a.label.localeCompare(b.label) ||
      a.id.localeCompare(b.id),
  );
}

type ModelConnectionIntent = Pick<
  import("./route.ts").ModelProvidersRouteData,
  "connect" | "pluginId" | "provider" | "connectProfile"
>;

export function pendingModelConnection<T extends ModelConnectionIntent>(
  next: T,
  previous: T | undefined,
  pending: T | null,
): T | null {
  return next.connect !== previous?.connect ||
    next.pluginId !== previous?.pluginId ||
    next.connectProfile !== previous?.connectProfile ||
    next.provider !== previous?.provider
    ? next.connect
      ? next
      : null
    : pending;
}

export function connectAction(
  intent: ModelConnectionIntent | null,
  login: Pick<import("./login-controller.ts").ModelProviderLogin, "busy" | "open">,
  search: HTMLInputElement | undefined,
  authStatus: ModelAuthStatusResult | null | undefined,
  openApiKey: (provider: string, profileId: string) => void,
): (() => void) | undefined {
  if (!intent) {
    return undefined;
  }
  const { pluginId, provider: providerId, connectProfile } = intent;
  if (connectProfile !== undefined) {
    if (login.busy || !authStatus || authStatus.unavailable) {
      return undefined;
    }
    const providers = authStatus.providers.filter(
      (entry) => canonicalModelAuthProviderId(entry.provider) === providerId,
    );
    for (const provider of providers) {
      const profile = provider.profiles.find((entry) => entry.profileId === connectProfile);
      if (!profile || !needsAccountReconnect(profile) || !hasDirectAccountRecovery(profile)) {
        continue;
      }
      if (profile.type === "api_key") {
        return () => openApiKey(provider.provider, profile.profileId);
      }
      const signInAs = modelAccountLabel(
        profile,
        providers.flatMap((entry) => entry.profiles),
      );
      return () => void login.open([provider.provider], { signInAs });
    }
  } else if (pluginId) {
    return login.busy ? undefined : () => void login.open(undefined, { pluginId });
  }
  if (providerId && connectProfile === undefined) {
    const provider = canonicalModelAuthProviderId(providerId);
    const groups = buildLoginProviders({ authStatus, allowQuickApiKey: true });
    const group =
      groups.find((entry) => entry.id === providerId) ??
      groups.find((entry) => canonicalModelAuthProviderId(entry.id) === provider) ??
      groups.find((entry) =>
        entry.authProviders.some((id) => canonicalModelAuthProviderId(id) === provider),
      );
    if (group) {
      return login.busy
        ? undefined
        : () => void login.open(group.authProviders, { select: group.id });
    }
  }
  if (search) {
    return () => {
      search.scrollIntoView({ block: "center" });
      search.focus({ preventScroll: true });
    };
  }
  return undefined;
}

export function providerAccounts(
  group: LoginProvider,
  authStatus?: ModelAuthStatusResult | null,
  recoveryProvider?: string,
) {
  if (!authStatus) {
    return [];
  }
  if (
    recoveryProvider &&
    group.authProviders.some((owner) => canonicalModelAuthProviderId(owner) === recoveryProvider)
  ) {
    return buildModelProviderCards({ authStatus, models: null, providerUsage: null }).filter(
      (card) => card.id === recoveryProvider,
    );
  }
  const owners = new Set(group.authProviders.map(normalizeProviderId));
  const providers: ModelAuthStatusResult["providers"] = [];
  for (const entry of authStatus.providers) {
    const ownsKey = owners.has(normalizeProviderId(entry.provider));
    const ownsProfiles = owners.has(normalizeProviderId(entry.authProvider ?? entry.provider));
    if (ownsKey && ownsProfiles) {
      providers.push(entry);
    } else if (ownsProfiles && entry.profiles.length) {
      const { apiKey: _key, ...profiles } = entry;
      providers.push(profiles);
    } else if (ownsKey && entry.apiKey) {
      providers.push({ ...entry, profiles: [] });
    }
  }
  return buildModelProviderCards({
    authStatus: { ...authStatus, providers },
    models: null,
    providerUsage: null,
  });
}

export function filterLoginProviders(groups: LoginProvider[], query: string): LoginProvider[] {
  const search = query.trim().toLocaleLowerCase().normalize("NFC");
  return groups.filter((group) =>
    [
      group.id,
      group.label,
      ...group.authProviders.flatMap((id) => [id, providerDisplayLabel(id)]),
      ...(group.apiKeyProviders.length ? [t("modelProviders.status.apiKey")] : []),
      ...group.choices.flatMap((choice) => [choice.label, choice.hint ?? ""]),
    ].some((text) => text.toLocaleLowerCase().normalize("NFC").includes(search)),
  );
}

export function directEntry(
  group: LoginProvider,
  authStatus?: ModelAuthStatusResult | null,
): { apiKeyProvider: string } | { choice: LoginChoice } | null {
  if (authStatus?.unavailable || hasProviderAccounts(providerAccounts(group, authStatus))) {
    return null;
  }
  const [apiKeyProvider, ...otherKeys] = group.apiKeyProviders;
  if (apiKeyProvider && !otherKeys.length && !group.choices.length) {
    return { apiKeyProvider };
  }
  return !apiKeyProvider && group.choices.length === 1 ? { choice: group.choices[0]! } : null;
}

export function resolveLoginSelection(
  config: Record<string, unknown> | null,
  agentId: string | null,
  authStatus?: ModelAuthStatusResult | null,
) {
  const modelRef = resolveAgentModelPrimary(config, agentId ?? "");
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
