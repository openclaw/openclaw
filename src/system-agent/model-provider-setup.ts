import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { listAgentIds } from "../agents/agent-roster.js";
import { resolveProviderConfigSecretInput } from "../agents/model-auth-provider-config.js";
import { resolveProviderIdForAuth } from "../agents/provider-auth-aliases.js";
import { isBuiltInModelProviderOverlayId } from "../config/model-provider-overlay-ids.js";
import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import { loadManifestMetadataSnapshot } from "../plugins/manifest-contract-eligibility.js";
import { passesManifestOwnerBasePolicy } from "../plugins/manifest-owner-policy.js";
import { resolveOfficialExternalProvider } from "../plugins/official-external-plugin-catalog.js";
import { resolveOfficialExternalPluginRepairHint } from "../plugins/official-external-plugin-repair-hints.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import {
  formatProviderLoginControlUiHandoff,
  isInstallableProviderLoginChoice,
  type ProviderChannelLoginChoice,
  resolveProviderChannelLoginChoice,
  usesProviderSetupWizard,
} from "../plugins/provider-login-options.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";
import { formatHumanList } from "../shared/human-list.js";

const CONNECT = "Open Settings → Models and select Connect on the provider’s card.";

function setupAlias(
  id: string,
  lookup: { config?: OpenClawConfig; metadataSnapshot: PluginMetadataSnapshot },
  officialId?: string,
) {
  const owner = resolveProviderIdForAuth(id, lookup);
  if (owner !== id) {
    const [claim, competing] = lookup.metadataSnapshot.owners.providerAuthAliases?.get(id) ?? [];
    if (
      !claim ||
      competing ||
      claim.target !== owner ||
      !passesManifestOwnerBasePolicy({
        plugin: claim.plugin,
        normalizedConfig: normalizePluginsConfig(lookup.config?.plugins),
      })
    ) {
      return "ambiguous";
    }
    // Some endpoint-specific auth aliases name a provider in another plugin.
    const [pluginId, other] = lookup.metadataSnapshot.owners.providers.get(owner) ?? [];
    return pluginId && !other
      ? { fallbackProviderId: owner, fallbackPluginId: pluginId }
      : "ambiguous";
  }
  // Catalog aliases share model names. Only an explicit auth alias above
  // can share sign-in across different endpoints or APIs.
  const [pluginId, other] = lookup.metadataSnapshot.owners.modelCatalogProviders.get(id) ?? [];
  if (other) {
    return "ambiguous";
  }
  const plugin = pluginId ? lookup.metadataSnapshot.byPluginId.get(pluginId) : undefined;
  const catalog = plugin?.modelCatalog;
  const alias = findNormalizedProviderValue(catalog?.aliases, id);
  const targetApi = alias && findNormalizedProviderValue(catalog?.providers, alias.provider)?.api;
  const changesApi = (api?: string) => Boolean(alias && api && api !== targetApi);
  const configured = findNormalizedProviderValue(lookup.config?.models?.providers, id);
  if (
    alias?.baseUrl ||
    changesApi(alias?.api) ||
    configured?.baseUrl?.trim() ||
    changesApi(configured?.api) ||
    configured?.models?.some((model) => model.baseUrl?.trim() || changesApi(model.api))
  ) {
    return "endpoint";
  }
  if (!alias) {
    return {
      fallbackProviderId: officialId,
      fallbackPluginId:
        officialId && officialId !== id
          ? resolveOfficialExternalPluginRepairHint(id)?.pluginId
          : undefined,
    };
  }
  return plugin?.providers.includes(alias.provider)
    ? { fallbackProviderId: alias.provider, fallbackPluginId: plugin.id }
    : "ambiguous";
}

function signInSteps(choices: ProviderChannelLoginChoice[]): string {
  const [only] = choices;
  if (only && choices.length === 1) {
    return formatProviderLoginControlUiHandoff(only);
  }
  const labels = (methods: ProviderChannelLoginChoice[]) =>
    formatHumanList(methods.map((method) => `“${method.label}”`));
  const wizard = choices.filter(usesProviderSetupWizard);
  const connect = choices.filter((choice) => !usesProviderSetupWizard(choice));
  const steps: string[] = [];
  if (wizard.length) {
    steps.push(`Open Settings → Models → Find local models and choose ${labels(wizard)}.`);
  }
  if (connect.length) {
    steps.push(CONNECT);
    steps.push(`Choose ${labels(connect)}.`);
  }
  return steps.join(" ");
}

// A configured key can name a saved profile even without an explicit auth mode.
// Check the same binding as the credential writer without reading the profile store.
function hasKeyBinding(config: OpenClawConfig | undefined, id: string): boolean {
  const { providerConfig, ref } = resolveProviderConfigSecretInput(config, id);
  return (ref ?? providerConfig?.apiKey) !== undefined;
}

function providerSteps(input: string): string {
  const config = selectLiveRuntimeConfig();
  const providers = config?.models?.providers;
  const names = Object.keys(providers ?? {});
  const matches = (id: string) => names.filter((name) => normalizeProviderId(name) === id);
  const raw = normalizeProviderId(input);
  const direct = matches(raw);
  const id = direct.length ? raw : raw.replace(/\s+/gu, "-");
  const [requested, duplicateRequest] = id === raw ? direct : matches(id);
  const configured = requested ? providers?.[requested] : undefined;
  if (configured?.auth === "none") {
    return "This provider is configured without authentication. Check its authentication setting in Settings → Models before adding a key.";
  }
  const official = resolveOfficialExternalProvider(id);
  const metadataSnapshot = loadManifestMetadataSnapshot({ config });
  const lookup = { config, metadataSnapshot, includeUntrustedWorkspacePlugins: false };
  const alias = setupAlias(id, lookup, official?.id);
  const result = resolveProviderChannelLoginChoice(
    // Qualified login references contain a case-sensitive manifest choice id.
    input.includes("/") ? input : id,
    {
      ...lookup,
      ...(typeof alias === "string" ? {} : alias),
      // A matching choice id from another service cannot claim a configured
      // endpoint or a missing official provider.
      providerOnly: Boolean(
        configured ||
        official ||
        typeof alias === "string" ||
        metadataSnapshot.owners.modelCatalogProviders.has(id) ||
        metadataSnapshot.owners.providers
          .get(id)
          ?.some((pluginId) => metadataSnapshot.byPluginId.get(pluginId)?.providers.includes(id)),
      ),
    },
    "model-setup",
  );
  if (result.status === "resolved" || result.status === "ambiguous") {
    const choices = result.status === "resolved" ? [result.choice] : result.choices;
    const [key, secondKey] = choices.filter((choice) => choice.quickApiKeySetup);
    // A family can group separate local and cloud providers. Only name a
    // credential destination when every option agrees on the same owner.
    if (
      !key ||
      secondKey ||
      !/^[a-z0-9][a-z0-9_-]*$/u.test(key.providerId) ||
      choices.some(
        (choice) => choice.pluginId !== key.pluginId || choice.providerId !== key.providerId,
      )
    ) {
      return signInSteps(choices);
    }
    const { providerId } = key;
    // Config writes are case-sensitive. Login and runtime can select different
    // entries when multiple keys normalize to the same provider.
    const [stored, duplicate] = matches(providerId);
    if (duplicateRequest || duplicate) {
      return "Multiple provider entries match. Check their endpoints in Settings → Models before choosing where to sign in.";
    }
    if (requested && providerId !== id && hasKeyBinding(config, requested)) {
      return "This provider has its own API key setting. Review its credential in Settings → Models before changing the shared account.";
    }
    const method = configured?.auth;
    const auth = method && method !== "api-key" ? method : stored && providers?.[stored]?.auth;
    if (auth && auth !== "api-key") {
      // Onboarding uses the exact setup-token method. Regional API key
      // choices can also mention tokens and must not replace a pinned token.
      const matching = choices.filter((choice) =>
        auth === "oauth"
          ? choice.mode === "chat" || choice.mode === "sign-in"
          : auth === "token" && choice.methodId === "setup-token",
      );
      if (matching.length) {
        return signInSteps(matching);
      }
      return "This connection uses another sign-in method. Check the provider’s sign-in options in Settings → Models.";
    }
    if (stored && config && listAgentIds(config).length > 1 && hasKeyBinding(config, stored)) {
      return `This provider already has a key in Gateway config for all agents. Review it in Settings → Models before changing it. The CLI cannot replace it for just one agent. ${signInSteps(choices)}`;
    }
    const path = formatConcreteConfigPath(["models", "providers", stored ?? providerId, "apiKey"]);
    const reference =
      stored || isBuiltInModelProviderOverlayId(providerId)
        ? ` To reuse a saved key across the Gateway, set \`${path}\` to its SecretRef.`
        : "";
    return `${signInSteps(choices)}${reference} For masked input on the Gateway host, run \`openclaw models auth paste-api-key --provider ${providerId} --agent AGENT_ID\`. Replace AGENT_ID with the intended agent’s id. Other agents can inherit credentials saved for \`main\`.`;
  }
  // A saved URL can outlive the official plugin. Only independent endpoints
  // should bypass the canonical provider's install and policy checks.
  if (alias === "endpoint" && official?.id !== id) {
    return "This connection needs its own endpoint. Check the provider’s endpoint and credential source in Settings → Models before changing its key.";
  }
  if (alias === "ambiguous") {
    return "Check the installed plugins in Settings → Models and specify the exact provider id before signing in.";
  }
  const install =
    official?.authChoices?.some(isInstallableProviderLoginChoice) &&
    resolveOfficialExternalPluginRepairHint(id);
  if (install) {
    if (
      !passesManifestOwnerBasePolicy({
        plugin: { id: install.pluginId },
        normalizedConfig: normalizePluginsConfig(config?.plugins),
      }) ||
      metadataSnapshot.byPluginId.has(install.pluginId) ||
      metadataSnapshot.index.plugins.some((plugin) => plugin.pluginId === install.pluginId)
    ) {
      return `${install.label} is unavailable for sign-in. Check its plugin settings and access policy before opening Settings → Models.`;
    }
    return `To install the official ${install.label} plugin, use \`plugin install ${install.installTarget}\` in a regular agent chat or local \`openclaw setup\`. Review the proposed change, then ask for sign-in options again.`;
  }
  return "No sign-in option matched that provider. Check its id and plugin in Settings → Models.";
}

export function formatModelProviderSetup(provider?: string): string {
  return [
    provider ? providerSteps(provider) : CONNECT,
    "Check the connected Gateway and selected System or agent scope first. Keep keys out of chat. To keep your current model, use sign-in only. Completing a setup wizard can change the selected model. Replacing credentials for a provider already in use can affect current work. Nothing has changed.",
  ].join(" ");
}
