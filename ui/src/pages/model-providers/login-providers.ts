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
import { isLocalPortalHostname } from "../../lib/gateway-locality.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { buildModelProviderCards } from "./data.ts";
import { hasProviderAccounts } from "./profiles-view.tsx";

registerModelSetupEnglish();

export type LoginChoice = ProviderLoginOption & { authProvider: string };

export type LoginProvider = {
  id: string;
  label: string;
  choices: LoginChoice[];
  authProviders: string[];
  /** Each provider whose key form this card offers; combined groups can hold several. */
  apiKeyProviders: string[];
  /** Provider-declared name of its key option (for example "Gemini API key"). */
  apiKeyLabel?: string;
  /** Setup suggests this provider first. */
  featured?: true;
};

/** A loopback callback can reach the Gateway only if both ends are local (or deliberately forwarded). */
export function remoteCodexMethods(
  provider: LoginProvider,
  gatewayUrl: string,
  page: Pick<Location, "hostname" | "href">,
) {
  if (
    provider.id !== "openai" ||
    (isLocalPortalHostname(page.hostname) &&
      isLocalPortalHostname(URL.parse(gatewayUrl, page.href)?.hostname ?? ""))
  ) {
    return undefined;
  }
  const device = provider.choices.find(
    (choice) => choice.id === "openai/openai" && choice.kind === "device-code",
  );
  if (!device) {
    return undefined;
  }
  const callback = provider.choices.find(
    (choice) => choice.id === "openai/openai-token-sharing" && choice.kind === "oauth",
  );
  return {
    device,
    callback,
    other: provider.choices.filter((choice) => choice !== device && choice !== callback),
  };
}

export function buildLoginProviders({
  providers,
  pluginId,
  authStatus,
  allowQuickApiKey,
}: {
  providers?: string[];
  pluginId?: string;
  authStatus?: ModelAuthStatusResult | null;
  allowQuickApiKey: boolean;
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
    // Providers that declare one manifest group share one card; each keeps its own auth owner.
    const groupId = capability.groupId?.trim();
    const loginOptions = capability.loginOptions ?? [];
    for (const option of loginOptions) {
      if (pluginId && option.pluginId !== pluginId) {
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
    // Quick-key support is independent of wizard choices. Keep the exact
    // capability owner for the key form even when its login brand is an alias.
    if (!pluginId && capability.quickApiKeySetup && allowQuickApiKey) {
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
    // One declared name labels the card; providers declaring different names share the brand name.
    const names = labels.get(group.id);
    group.label =
      names?.size === 1
        ? [...names][0]!
        : group.authProviders.length > 1
          ? formatRawProviderLabel(group.id)
          : providerDisplayLabel(group.id);
  }
  // Browser sign-in needs no key to paste, so those providers lead.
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
  "connect" | "pluginId" | "provider"
>;

export function pendingModelConnection<T extends ModelConnectionIntent>(
  next: T,
  previous: T | undefined,
  pending: T | null,
): T | null {
  return next.connect !== previous?.connect ||
    next.pluginId !== previous?.pluginId ||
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
): (() => void) | undefined {
  if (!intent) {
    return undefined;
  }
  const { pluginId, provider: providerId } = intent;
  if (pluginId) {
    return login.busy ? undefined : () => void login.open(undefined, { pluginId });
  }
  if (providerId) {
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

/** Saved accounts this agent can already use with one login provider. */
export function providerAccounts(group: LoginProvider, authStatus?: ModelAuthStatusResult | null) {
  return authStatus
    ? buildModelProviderCards({ authStatus, models: null, providerUsage: null }).filter((card) =>
        group.authProviders.some((owner) => card.id === canonicalModelAuthProviderId(owner)),
      )
    : [];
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

/** One way in and nothing saved: the method step would be a single button, so skip it. */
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
