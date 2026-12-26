import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveRuntimeCliBackends } from "../../plugins/cli-backends.runtime.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolveNativeLoginBackendId } from "../cli-runner/cli-backend-auth-policy.js";
import {
  ensureAuthProfileStore,
  ensureAuthProfileStoreAsync,
  resolveAuthProfileOrder,
  resolveModelAuthMode,
} from "../model-auth.js";
import { resolveCliRuntimeExecutionProvider } from "../model-runtime-aliases.js";

type EmbeddedCliBackendDispatchEligibilityParams = {
  provider?: string;
  model?: string;
  agentId?: string;
  authProfileId?: string;
  config?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  preparedAuthStore?: AuthProfileStore;
};

/** The CLI backend a run on this provider would dispatch to, if any. */
export function resolveCliBackendForDispatch(
  params: EmbeddedCliBackendDispatchEligibilityParams,
): { provider: string; id: string; subscriptionAuthDispatch: boolean } | undefined {
  const backends = new Map(
    resolveRuntimeCliBackends("metadata").map((backend) => [
      normalizeProviderId(backend.id),
      backend,
    ]),
  );
  const requestedProvider = normalizeProviderId(params.provider ?? "");
  const provider = backends.has(requestedProvider)
    ? requestedProvider
    : normalizeProviderId(
        resolveCliRuntimeExecutionProvider({
          provider: params.provider ?? "",
          cfg: params.config,
          agentId: params.agentId,
          modelId: params.model,
          authProfileId: params.authProfileId,
          preparedAuthStore: params.preparedAuthStore,
        }) ?? "",
      );
  const backend = backends.get(provider);
  return backend
    ? {
        provider,
        id: backend.id,
        subscriptionAuthDispatch: backend.subscriptionAuthDispatch === true,
      }
    : undefined;
}

function resolveDispatchProvider(
  params: EmbeddedCliBackendDispatchEligibilityParams,
): string | undefined {
  const backend = resolveCliBackendForDispatch(params);
  return backend?.subscriptionAuthDispatch ? backend.provider : undefined;
}

function canDispatchWithAuthStore(
  params: EmbeddedCliBackendDispatchEligibilityParams,
  provider: string,
  store: AuthProfileStore,
): boolean {
  if (resolveNativeLoginBackendId(params.authProfileId?.trim()) === provider) {
    return true;
  }
  const pinnedType = params.authProfileId
    ? store.profiles[params.authProfileId.trim()]?.type
    : undefined;
  const [selectedProfileId] = resolveAuthProfileOrder({
    cfg: params.config,
    store,
    provider,
  });
  const selectedType =
    pinnedType ?? (selectedProfileId ? store.profiles[selectedProfileId]?.type : undefined);
  const authMode =
    selectedType === "api_key"
      ? "api-key"
      : selectedType === "oauth" || selectedType === "token"
        ? selectedType
        : resolveModelAuthMode(provider, params.config, store, {
            workspaceDir: params.workspaceDir,
          });
  return authMode !== "api-key" && authMode !== "mixed" && authMode !== "aws-sdk";
}

/** @deprecated Use resolveEmbeddedCliBackendDispatchEligibilityAsync for worker-owned reads. */
export function resolveEmbeddedCliBackendDispatchEligibility(
  params: EmbeddedCliBackendDispatchEligibilityParams,
): { provider: string } | undefined {
  const provider = resolveDispatchProvider(params);
  if (!provider) {
    return undefined;
  }
  try {
    const store =
      params.preparedAuthStore ??
      ensureAuthProfileStore(params.agentDir, { config: params.config });
    if (!canDispatchWithAuthStore(params, provider, store)) {
      return undefined;
    }
  } catch {}
  return { provider };
}

export async function resolveEmbeddedCliBackendDispatchEligibilityAsync(
  params: EmbeddedCliBackendDispatchEligibilityParams,
): Promise<{ provider: string } | undefined> {
  const provider = resolveDispatchProvider(params);
  if (!provider) {
    return undefined;
  }
  try {
    const store =
      params.preparedAuthStore ??
      (await ensureAuthProfileStoreAsync(params.agentDir, { config: params.config }));
    if (!canDispatchWithAuthStore(params, provider, store)) {
      return undefined;
    }
  } catch {}
  return { provider };
}
