import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { listAgentIds } from "../agents/agent-roster.js";
import { resolveExplicitAuthOrderSelection } from "../agents/auth-profiles/explicit-order.js";
import { resolveDefaultTokenProfileId } from "../agents/auth-profiles/identity.js";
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
  PROVIDER_LOGIN_CONTROLS,
  PROVIDER_ROW_LOGIN_CONTROLS,
  type ProviderChannelLoginChoice,
  resolveProviderChannelLoginChoice,
  usesProviderSetupWizard,
} from "../plugins/provider-login-options.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";
import { formatHumanList } from "../shared/human-list.js";

const KEY_PRECEDENCE =
  "A saved profile or environment key can take precedence over a new SecretRef. To rotate a key, update the credential in use.";
const REPLACE_KEY =
  "Choosing API key can replace a shared key, even through Add account. Check who shares it before saving. In Settings → Models, expand the provider. For one saved key, choose Replace. For multiple keys, use Set API key → Choose account. Rotate external keys at their source.";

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
    const [pluginId, other] = lookup.metadataSnapshot.owners.providers.get(owner) ?? [];
    return pluginId && !other
      ? { fallbackProviderId: owner, fallbackPluginId: pluginId }
      : "ambiguous";
  }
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

function signInSteps(choices: ProviderChannelLoginChoice[], useRow = false): string {
  const [only] = choices;
  if (!useRow && only && choices.length === 1) {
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
    steps.push(useRow ? PROVIDER_ROW_LOGIN_CONTROLS : PROVIDER_LOGIN_CONTROLS);
    steps.push(`Choose ${labels(connect)}.`);
  }
  return steps.join(" ");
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
  const endpoint =
    configured ||
    metadataSnapshot.owners.providers
      .get(id)
      ?.some((pluginId) => metadataSnapshot.byPluginId.get(pluginId)?.providers.includes(id));
  const result = resolveProviderChannelLoginChoice(
    input.includes("/") ? input : id,
    {
      ...lookup,
      ...(typeof alias === "string" ? {} : alias),
      providerOnly: Boolean(
        endpoint ||
        official ||
        typeof alias === "string" ||
        metadataSnapshot.owners.modelCatalogProviders.has(id),
      ),
    },
    "model-setup",
  );
  if (result.status === "resolved" || result.status === "ambiguous") {
    const choices = result.status === "resolved" ? [result.choice] : result.choices;
    const [key, secondKey] = choices.filter((choice) => choice.quickApiKeySetup);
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
    const [stored, duplicate] = matches(providerId);
    if (duplicateRequest || duplicate) {
      return "Multiple provider entries match. Check their endpoints in Settings → Models before choosing where to sign in.";
    }
    const inspect = `Check the account and sign-in method in Settings → Models. On the Gateway host, replace AGENT_ID with the intended agent’s id. Compare \`openclaw models auth order get --provider ${providerId} --agent AGENT_ID\` with \`openclaw models auth list --provider ${providerId} --agent AGENT_ID --json\` before changing a credential. Keep account details out of chat.`;
    // Auth aliases share profiles, but both config edits and paste-api-key can rebind the
    // login owner's endpoint. A request for a different endpoint only warrants inspection.
    if (endpoint && id !== providerId) {
      return `This endpoint can use a shared sign-in. Review its own API key setting before changing the shared account. ${inspect}`;
    }
    const { providerConfig, ref } = resolveProviderConfigSecretInput(config, providerId);
    const auth = providerConfig?.auth;
    const binding = ref ?? providerConfig?.apiKey;
    if (auth && auth !== "api-key") {
      // A named profile can win before the declared auth method. Only the agent knows its type.
      if (binding !== undefined) {
        return inspect;
      }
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
    const shared = binding !== undefined && config && listAgentIds(config).length > 1;
    const { order } = resolveExplicitAuthOrderSelection({
      storeOrder: undefined,
      configuredOrder: config?.auth?.order,
      providerKey: id,
      providerAuthKey: providerId,
    });
    const profiles = config?.auth?.profiles;
    const manual = profiles?.[resolveDefaultTokenProfileId(providerId)];
    const storedLookup = { ...lookup, storedCredential: true };
    const [account, another] = Object.values(profiles ?? {}).filter(
      (profile) => resolveProviderIdForAuth(profile.provider, storedLookup) === providerId,
    );
    const token =
      account?.mode === "token" &&
      binding === undefined &&
      !auth &&
      choices.find((choice) => choice.methodId === "setup-token");
    if (
      shared ||
      typeof binding === "string" ||
      order !== undefined ||
      another ||
      (manual && manual !== account) ||
      (account && account.mode !== "api_key" && !token)
    ) {
      const scope = shared ? "Gateway config sets this credential for all agents. " : "";
      return `${scope}${inspect} ${PROVIDER_ROW_LOGIN_CONTROLS} ${REPLACE_KEY}`;
    }
    if (token) {
      return `${inspect} For a new sign-in, the wizard can create a separate profile. ${signInSteps([token])}`;
    }
    if (binding !== undefined || account) {
      return `${inspect} ${KEY_PRECEDENCE} ${REPLACE_KEY} ${signInSteps(choices, true)}`;
    }
    const path = formatConcreteConfigPath(["models", "providers", stored ?? providerId, "apiKey"]);
    const reference =
      stored || isBuiltInModelProviderOverlayId(providerId)
        ? ` ${KEY_PRECEDENCE} For a shared Gateway key, set \`${path}\` to its SecretRef instead of pasting a key.`
        : "";
    const keyOnly = choices.length > 1 ? ` The next steps apply only to “${key.label}”.` : "";
    // An agent-private profile can be absent from Gateway config. Check the agent's store
    // before suggesting the default writer, which can replace that profile in place.
    const paste = `Masked entry can replace an existing key, including one saved only for this agent. Continue only if the agent has no saved account and the Gateway has no shared key or SecretRef for this provider. On the Gateway host, run \`openclaw models auth paste-api-key --provider ${providerId} --agent AGENT_ID\`. Other agents can inherit credentials saved for \`main\`.`;
    return `${inspect} ${signInSteps(choices)}${keyOnly} ${REPLACE_KEY}${reference} ${paste}`;
  }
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
    provider ? providerSteps(provider) : PROVIDER_LOGIN_CONTROLS,
    "Check the connected Gateway and selected System or agent scope first. Keep keys out of chat. To keep your current model, use sign-in only. Completing a setup wizard can change the selected model. Replacing credentials for a provider already in use can affect current work. Nothing has changed.",
  ].join(" ");
}
