import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import {
  AuthProfileOrderStaleError,
  type AuthProfileStore,
  collectExternalAuthProfileProviders,
  externalCliDiscoveryForProviderAuth,
  ensureAuthProfileStoreAsync,
  resolveAuthStatePathForDisplayAsync,
  setAuthProfileOrder,
} from "../../agents/auth-profiles.js";
import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import { findNormalizedProviderValue, normalizeProviderId } from "../../agents/model-selection.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { formatCliCommand } from "../../cli/command-format.js";
import {
  captureBillingRoutesBeforeAuthStoreWrite,
  reportCommittedBillingRouteChanges,
} from "../../config/mutate.billing-route.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ModelAuthStatusResult } from "../../gateway/server-methods/models-auth-status.types.js";
import { type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { shortenHomePath } from "../../utils.js";
import { refreshRunningGatewayAuthState } from "./auth-refresh.js";
import { loadModelsConfig } from "./load-config.js";
import { resolveModelsTargetAgent } from "./shared.js";

function describeOrder(store: AuthProfileStore, provider: string, cfg: OpenClawConfig): string[] {
  const authProvider = resolveProviderIdForAuth(provider, { config: cfg });
  const canonical = findNormalizedProviderValue(store.order, authProvider);
  if (canonical !== undefined) {
    return canonical;
  }
  return (
    Object.entries(store.order ?? {})
      .filter(([key]) => resolveProviderIdForAuth(key, { config: cfg }) === authProvider)
      .toSorted(([left], [right]) => left.localeCompare(right))[0]?.[1] ?? []
  );
}

function describeEffectiveOrder(store: AuthProfileStore, cfg: OpenClawConfig, provider: string) {
  const order = resolveAuthProfileOrder({ cfg, store, provider, readinessMode: "read-only" });
  return `effective order: ${order.length > 0 ? order.join(", ") : "none"}`;
}

async function resolveAuthOrderContext(
  opts: { provider: string; agent?: string },
  runtime: RuntimeEnv,
  kind: "read" | "mutation",
) {
  const rawProvider = opts.provider?.trim();
  if (!rawProvider) {
    throw new Error(
      `Missing --provider. Run ${formatCliCommand("openclaw models auth list")} to see saved provider profiles.`,
    );
  }
  const provider = normalizeProviderId(rawProvider);
  const cfg = await loadModelsConfig({ commandName: "models auth-order", runtime });
  const { agentId, agentDir } = resolveModelsTargetAgent(cfg, opts.agent, { kind });
  return { cfg, agentId, agentDir, provider };
}

export async function modelsAuthOrderGetCommand(
  opts: { provider: string; agent?: string; json?: boolean },
  runtime: RuntimeEnv,
) {
  const { cfg, agentId, agentDir, provider } = await resolveAuthOrderContext(opts, runtime, "read");
  const store = await ensureAuthProfileStoreAsync(agentDir, {
    externalCli: externalCliDiscoveryForProviderAuth({ cfg, provider }),
  });
  const order = describeOrder(store, provider, cfg);

  if (opts.json) {
    writeRuntimeJson(runtime, {
      agentId,
      agentDir,
      provider,
      authStatePath: shortenHomePath(await resolveAuthStatePathForDisplayAsync(agentDir)),
      order: order.length > 0 ? order : null,
    });
    return;
  }

  runtime.log(`Agent: ${agentId}`);
  runtime.log(`Provider: ${provider}`);
  runtime.log(
    `Auth state store: ${shortenHomePath(await resolveAuthStatePathForDisplayAsync(agentDir))}`,
  );
  runtime.log(
    order.length > 0
      ? `Auth profile order override: ${order.join(", ")}`
      : `Auth profile order override: none (${describeEffectiveOrder(store, cfg, provider)})`,
  );
}

export function renderGatewayModelsAuthOrderGet(
  status: ModelAuthStatusResult,
  opts: { provider: string; agent?: string; json?: boolean },
  runtime: RuntimeEnv,
): void {
  if (status.unavailable) {
    throw new Error(status.unavailable.message);
  }
  const rawProvider = opts.provider?.trim();
  if (!rawProvider) {
    throw new Error(
      `Missing --provider. Run ${formatCliCommand("openclaw models auth list")} to see saved provider profiles.`,
    );
  }
  const provider = normalizeProviderId(rawProvider);
  const authProvider = resolveProviderIdForAuth(provider);
  const entry = status.providers.find(
    (candidate) =>
      normalizeProviderId(candidate.provider) === provider ||
      normalizeProviderId(candidate.authProvider ?? candidate.provider) === provider ||
      resolveProviderIdForAuth(candidate.provider) === authProvider ||
      resolveProviderIdForAuth(candidate.authProvider ?? candidate.provider) === authProvider,
  );
  const order = entry?.profileOrder ?? [];
  const effectiveOrder =
    entry?.effectiveProfileOrder ?? entry?.profiles.map((profile) => profile.profileId) ?? [];

  if (opts.json) {
    writeRuntimeJson(runtime, {
      agentId: opts.agent ?? null,
      provider,
      order: order.length > 0 ? order : null,
    });
    return;
  }

  if (opts.agent) {
    runtime.log(terminalText`Agent: ${opts.agent}`);
  }
  runtime.log(terminalText`Provider: ${provider}`);
  runtime.log("Auth state store: live Gateway");
  runtime.log(
    order.length > 0
      ? terminalText`Auth profile order override: ${order.join(", ")}`
      : terminalText`Auth profile order override: none (effective order: ${effectiveOrder.length > 0 ? effectiveOrder.join(", ") : "none"})`,
  );
}

export async function saveModelAuthProfileOrder(params: {
  cfg: OpenClawConfig;
  agentDir: string;
  provider: string;
  order: string[] | null;
  externalProfileProviders?: Readonly<Record<string, string>>;
  resolveProvider?: (provider: string, options?: { storedCredential?: boolean }) => string;
}): Promise<{ store: AuthProfileStore; billingRouteWarnings: string[] } | null> {
  const { cfg, agentDir, provider, order, externalProfileProviders, resolveProvider } = params;
  const previousRoutes = await captureBillingRoutesBeforeAuthStoreWrite(cfg);
  const store = await setAuthProfileOrder({
    agentDir,
    provider,
    order,
    ...(externalProfileProviders ? { externalProfileProviders } : {}),
    ...(resolveProvider ? { resolveProvider } : {}),
  });
  if (!store) {
    return null;
  }
  const billingRouteWarnings = previousRoutes?.size
    ? await reportCommittedBillingRouteChanges({
        before: cfg,
        after: cfg,
        authStoreChange: { before: previousRoutes },
      })
    : [];
  return { store, billingRouteWarnings };
}

export type ModelsAuthOrderUpdateResult = {
  agentId: string;
  provider: string;
  order: string[] | null;
};

export async function modelsAuthOrderUpdateCommand(
  opts: { provider: string; agent?: string; order: string[] | null; json?: boolean },
  runtime: RuntimeEnv,
): Promise<ModelsAuthOrderUpdateResult | void> {
  const context = await resolveAuthOrderContext(opts, runtime, "mutation");
  const { cfg, agentId, agentDir, provider } = context;

  const store =
    opts.order === null
      ? null
      : await ensureAuthProfileStoreAsync(agentDir, {
          externalCli: externalCliDiscoveryForProviderAuth({ cfg, provider }),
        });
  const providerKey = resolveProviderIdForAuth(provider, { config: cfg });
  const target = `--provider ${provider} --agent ${agentId}`;
  const requested = opts.order === null ? null : normalizeStringEntries(opts.order ?? []);
  if (requested?.length === 0) {
    throw new Error(
      `Missing profile ids. Run ${formatCliCommand(`openclaw models auth list ${target}`)} to choose one or more profile ids.`,
    );
  }

  for (const profileId of requested ?? []) {
    const cred = store?.profiles[profileId];
    if (!cred) {
      throw new Error(
        `Auth profile "${profileId}" not found in ${shortenHomePath(agentDir)}. Run ${formatCliCommand(`openclaw models auth list ${target}`)} to see saved profiles.`,
      );
    }
    if (
      resolveProviderIdForAuth(cred.provider, { config: cfg, storedCredential: true }) !==
      providerKey
    ) {
      throw new Error(`Auth profile "${profileId}" is for ${cred.provider}, not ${provider}.`);
    }
  }

  const externalProfileProviders = collectExternalAuthProfileProviders(store, requested);
  let updated: Awaited<ReturnType<typeof saveModelAuthProfileOrder>>;
  try {
    updated = await saveModelAuthProfileOrder({
      cfg,
      agentDir,
      provider: providerKey,
      order: requested,
      ...(externalProfileProviders ? { externalProfileProviders } : {}),
      ...(requested
        ? {
            resolveProvider: (candidate: string, options?: { storedCredential?: boolean }) =>
              resolveProviderIdForAuth(candidate, { config: cfg, ...options }),
          }
        : {}),
    });
  } catch (error) {
    if (error instanceof AuthProfileOrderStaleError) {
      throw new Error(
        `${error.message} Run ${formatCliCommand(`openclaw models auth list ${target}`)} to see available profiles, then retry.`,
        { cause: error },
      );
    }
    throw error;
  }
  if (!updated) {
    const command = requested
      ? `openclaw models auth order set ${target} <profileIds...>`
      : `openclaw models auth order clear ${target}`;
    throw new Error(
      `Failed to update auth state; the auth state lock may be busy. Wait a moment and rerun ${formatCliCommand(command)}.`,
    );
  }

  const effectiveStore = requested
    ? updated.store
    : await ensureAuthProfileStoreAsync(agentDir, {
        externalCli: externalCliDiscoveryForProviderAuth({ cfg, provider }),
      });
  const order = describeOrder(effectiveStore, provider, cfg);
  if (!opts.json) {
    runtime.log(`Agent: ${agentId}`);
    runtime.log(`Provider: ${provider}`);
    runtime.log(
      requested
        ? `Auth profile order override: ${order.join(", ")}`
        : `Auth profile order override cleared; ${describeEffectiveOrder(effectiveStore, cfg, provider)}.`,
    );
  }
  await refreshRunningGatewayAuthState(agentId, "update", runtime);
  return opts.json ? { agentId, provider, order: order.length > 0 ? order : null } : undefined;
}
