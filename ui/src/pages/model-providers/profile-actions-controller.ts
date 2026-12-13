import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { isModelsAuthProfileRenameParams } from "../../../../packages/gateway-protocol/src/compiled/protocol.generated/predicates.js";
import {
  collectBaseArrayPaths,
  formatConfigPatchPath,
} from "../../../../src/config/patch-replace-paths.js";
import type {
  ModelAuthLogoutResult,
  ModelAuthOrderSetResult,
  ModelAuthProfileRenameResult,
} from "../../../../src/gateway/server-methods/models-auth-status.types.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ModelsProbeResult } from "../../api/types.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { t } from "../../i18n/index.ts";
import type { RuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { invalidateModelAuthStatusRequests } from "../../lib/model-auth-request-state.ts";
import { showToast } from "../../lib/toast.ts";
import {
  mergeProbeResults,
  modelProviderErrorMessage,
  modelProviderMutationWarnings,
} from "./config-mutation.ts";
import type { ModelProviderAuthReconciler } from "./core-load.ts";
import type {
  ModelProviderLogoutTarget,
  ModelProviderPendingLogout,
  ModelProviderRemovalTarget,
} from "./data.ts";
import type { ModelProvidersData } from "./load.ts";
import {
  configOrderBusyKey,
  showProfileActionError,
  showProfileActionWarning,
  showProfileLogoutSuccess,
} from "./profiles-view.tsx";
import { updateRecordEntry } from "./record-state.ts";

type PendingProfileOrder = {
  profileIds: string[] | null;
  optimisticOrder: string[];
};

function applyProfileName(
  authStatus: NonNullable<ModelProvidersData["authStatus"]>,
  { profileId, displayName }: ModelAuthProfileRenameResult,
  previous?: string | null,
): NonNullable<ModelProvidersData["authStatus"]> {
  const providers = authStatus.providers.map((provider) => {
    const profile = provider.profiles.find(
      (candidate) =>
        candidate.profileId === profileId &&
        candidate.renameSupported &&
        (previous === undefined || (candidate.displayName ?? null) === previous),
    );
    return profile
      ? {
          ...provider,
          profiles: provider.profiles.map((candidate) =>
            candidate === profile
              ? { ...profile, displayName: displayName ?? undefined }
              : candidate,
          ),
        }
      : provider;
  });
  return { ...authStatus, providers };
}

export function createModelProviderProfileActions(options: {
  getAgentEpoch: () => number;
  getAgentId: () => string;
  getClient: () => GatewayBrowserClient | null;
  getClientEpoch: () => number;
  getData: () => ModelProvidersData | null;
  getOrders: () => Record<string, string[]>;
  setData: (data: ModelProvidersData) => void;
  setOrders: (orders: Record<string, string[]>) => void;
  setRenamePreview: (profileId: string, name: string | null) => void;
  canMutate: () => boolean;
  hasMutationAccess: () => boolean;
  isBusy: (key: string) => boolean;
  setBusy: (key: string, value: boolean) => void;
  setProbeResult: (cardId: string, result: ModelsProbeResult | null) => void;
  clearMessage: (cardId: string) => void;
  cancelRefresh: () => void;
  refresh: (force?: boolean, reconcileAuth?: ModelProviderAuthReconciler) => Promise<void>;
  getConfig: () => RuntimeConfigCapability;
  isCurrentClient: (client: GatewayBrowserClient, epoch: number) => boolean;
  onLogoutStarted: (receipt: { cardId: string; completion: Promise<void> }) => void;
}) {
  let logoutConfirmation: AbortController | null = null;
  let probeEpochs = new Map<string, number>();
  const pendingOrders = new Map<string, PendingProfileOrder>();
  const activeOrderProviders = new Set<string>();

  function beginProbe(cardId: string): () => boolean {
    const epoch = (probeEpochs.get(cardId) ?? 0) + 1;
    probeEpochs.set(cardId, epoch);
    return () => probeEpochs.get(cardId) === epoch;
  }

  function clearProbe(cardId: string): () => boolean {
    const isLatest = beginProbe(cardId);
    options.setBusy("probe:" + cardId, false);
    options.setProbeResult(cardId, null);
    return isLatest;
  }

  /**
   * Account targets sign out their profiles; removal targets clear a provider or its API key.
   * `disconnect` revokes the one targeted sign-in at its provider before removing it.
   */
  async function logout(
    cardId: string,
    targets: Array<ModelProviderLogoutTarget | ModelProviderRemovalTarget>,
    disconnect?: { account: string },
  ): Promise<void> {
    const client = options.getClient();
    const key = `logout:${cardId}`;
    if (!client || !options.canMutate() || options.isBusy(key)) {
      return;
    }
    const scope = captureScope(client);
    clearProbe(cardId);
    options.setBusy(key, true);
    options.clearMessage(cardId);
    const completion = settleLogout(
      key,
      targets,
      scope,
      disconnect && {
        ...disconnect,
        // The toast outlives the page state; retry only under the Gateway and agent it named.
        retry: () => {
          if (scope.isCurrent()) {
            void logout(cardId, targets, disconnect);
          }
        },
      },
    );
    options.onLogoutStarted({ cardId, completion });
    return completion;
  }

  async function settleLogout(
    key: string,
    targets: Array<ModelProviderLogoutTarget | ModelProviderRemovalTarget>,
    { agentId, isCurrent }: ReturnType<typeof captureScope>,
    disconnect: { account: string; retry: () => void } | undefined,
  ): Promise<void> {
    const receipts: ModelAuthLogoutResult[] = [];
    try {
      const result = await options.getConfig().runExternalMutation(
        async (activeClient) => {
          try {
            for (const target of targets) {
              if (!isCurrent() || !options.hasMutationAccess()) {
                throw new Error(t("modelProviders.remove.accessChanged"));
              }
              receipts.push(
                await activeClient.request<ModelAuthLogoutResult>("models.authLogout", {
                  ...target,
                  ...(disconnect ? { revoke: true } : {}),
                  agentId,
                }),
              );
            }
          } finally {
            invalidateModelAuthStatusRequests(activeClient);
          }
          const warning = receipts.flatMap((receipt) => receipt.warning ?? []).join(" ");
          return { ...receipts.at(-1)!, ...(warning ? { warning } : {}) };
        },
        { canDispatch: () => isCurrent() && options.canMutate() },
      );
      if (!isCurrent()) {
        return;
      }
      if (!result.ok) {
        let refreshError: string | undefined;
        try {
          await options.refresh();
          refreshError = options.getData()?.error ?? undefined;
        } catch (error) {
          refreshError = modelProviderErrorMessage(error);
        }
        if (isCurrent() && disconnect) {
          // The Gateway keeps the sign-in when the provider did not confirm the revoke.
          showToast({
            message: t("modelProviders.disconnect.failed", { account: disconnect.account }),
            description: [result.error, refreshError].filter(Boolean).join(" "),
            severity: "error",
            durationMs: null,
            actionLabel: t("modelProviders.disconnect.retry"),
            actionPrimary: true,
            onAction: disconnect.retry,
          });
        } else if (isCurrent()) {
          const completed = new Set(receipts.flatMap((receipt) => receipt.removedProfiles ?? []));
          showProfileActionError(
            [
              receipts.length
                ? t("modelProviders.remove.partial", { count: String(completed.size) })
                : "",
              ...receipts.flatMap((receipt) => receipt.warning ?? []),
              result.error,
              refreshError,
            ]
              .filter(Boolean)
              .join(" "),
          );
        }
        return;
      }
      const warning = await modelProviderMutationWarnings(result, async () => {
        await options.refresh();
        return options.getData()?.error;
      });
      if (isCurrent()) {
        showProfileLogoutSuccess(warning || undefined);
      }
    } catch (error) {
      if (isCurrent()) {
        showProfileActionError(error);
      }
    } finally {
      if (isCurrent()) {
        options.setBusy(key, false);
      }
    }
  }

  async function flushOrder(provider: string): Promise<void> {
    if (activeOrderProviders.has(provider)) {
      return;
    }
    activeOrderProviders.add(provider);
    let pending: PendingProfileOrder | undefined;
    try {
      while (true) {
        pending = pendingOrders.get(provider);
        if (!pending) {
          return;
        }
        const client = options.getClient();
        if (!client || !options.canMutate()) {
          return;
        }
        const { agentId, isCurrent } = captureScope(client);
        try {
          const result = await client.request<ModelAuthOrderSetResult>("models.authOrderSet", {
            provider,
            ...(pending.profileIds ? { profileIds: pending.profileIds } : {}),
            agentId,
          });
          invalidateModelAuthStatusRequests(client);
          if (!isCurrent()) {
            return;
          }
          if (pendingOrders.get(provider) === pending) {
            pendingOrders.delete(provider);
          }
          if (pending.profileIds && !result.warning) {
            options.cancelRefresh();
            applyOrder(provider, pending.profileIds);
            void options.refresh();
          } else {
            await options.refresh();
            if (!isCurrent()) {
              return;
            }
          }
          const cleared = clearOptimisticOrder(provider, pending.optimisticOrder);
          const warning = [...(result.billingRouteWarnings ?? []), cleared ? result.warning : ""]
            .filter(Boolean)
            .join(" ");
          if (warning) {
            showProfileActionWarning(warning);
          }
        } catch (error) {
          if (!isCurrent()) {
            return;
          }
          if (pendingOrders.get(provider) === pending) {
            showProfileActionError(error);
          }
          return;
        }
      }
    } finally {
      activeOrderProviders.delete(provider);
      // A stale save can finish after a new agent queued the same provider.
      // Re-enter after releasing the slot so the new scope's intent is not stranded.
      if (
        pendingOrders.has(provider) &&
        pendingOrders.get(provider) !== pending &&
        options.canMutate()
      ) {
        void flushOrder(provider);
      }
    }
  }

  function captureScope(client: GatewayBrowserClient) {
    const clientEpoch = options.getClientEpoch();
    const agentId = options.getAgentId();
    const agentEpoch = options.getAgentEpoch();
    return {
      agentId,
      isCurrent: () =>
        options.isCurrentClient(client, clientEpoch) &&
        options.getAgentEpoch() === agentEpoch &&
        options.getAgentId() === agentId,
    };
  }

  function clearOptimisticOrder(provider: string, expected: string[]): boolean {
    const orders = options.getOrders();
    if (orders[provider] !== expected) {
      return false;
    }
    options.setOrders(updateRecordEntry<string[]>(orders, provider, null));
    return true;
  }

  function applyOrder(provider: string, profileIds: string[]): void {
    const data = options.getData();
    const authStatus = data?.authStatus;
    if (!data || !authStatus) {
      return;
    }
    const providers = authStatus.providers.map((candidate) =>
      (candidate.authProvider ?? candidate.provider) === provider
        ? { ...candidate, profileOrder: [...profileIds], profileOrderStored: true }
        : candidate,
    );
    options.setData({ ...data, authStatus: { ...authStatus, providers } });
  }
  /** Removes config `auth.order` for this credential provider; it applies to every agent. */
  async function clearConfigOrder(cardId: string, provider: string): Promise<void> {
    const client = options.getClient();
    const busyKey = configOrderBusyKey(provider);
    if (!client || !options.canMutate() || options.isBusy(busyKey)) {
      return;
    }
    const { isCurrent } = captureScope(client);
    // The Gateway matches auth.order by the credential provider or a route provider id.
    const providerIds = new Set(
      [
        provider,
        ...(options.getData()?.authStatus?.providers ?? [])
          .filter((candidate) => (candidate.authProvider ?? candidate.provider) === provider)
          .map((candidate) => candidate.provider),
      ].map(normalizeProviderId),
    );
    const config = options.getConfig();
    options.setBusy(busyKey, true);
    options.clearMessage(cardId);
    try {
      const patched = await config.patchFromSnapshot((snapshot) => {
        const order = asNullableRecord(asNullableRecord(snapshot.auth)?.order) ?? {};
        const keys = Object.keys(order).filter((key) => providerIds.has(normalizeProviderId(key)));
        if (keys.length === 0) {
          return { error: t("modelProviders.profiles.clearConfigOrderChanged", { provider }) };
        }
        const clearsAll = keys.length === Object.keys(order).length;
        return {
          options: {
            raw: {
              auth: {
                order: clearsAll ? null : Object.fromEntries(keys.map((key) => [key, null])),
              },
            },
            note: t("modelProviders.profiles.clearConfigOrderNote", { provider }),
            replacePaths: keys.map((key) => formatConfigPatchPath("auth.order", key)),
            canDispatch: () => isCurrent() && options.hasMutationAccess(),
          },
        };
      });
      if (!isCurrent()) {
        return;
      }
      if (!patched) {
        showProfileActionError(config.state.lastError ?? t("modelProviders.configUnavailable"));
      }
      invalidateModelAuthStatusRequests(client);
      await options.refresh();
    } catch (error) {
      if (isCurrent()) {
        showProfileActionError(error);
      }
    } finally {
      if (isCurrent()) {
        options.setBusy(busyKey, false);
      }
    }
  }

  function setOrder(cardId: string, provider: string, profileIds: string[] | null): void {
    const providerStatus = options
      .getData()
      ?.authStatus?.providers.find((candidate) => candidate.provider === provider);
    const optimisticOrder =
      profileIds ?? providerStatus?.profiles.map((profile) => profile.profileId) ?? [];
    options.setOrders({ ...options.getOrders(), [provider]: optimisticOrder });
    pendingOrders.set(provider, { profileIds, optimisticOrder });
    options.clearMessage(cardId);
    void flushOrder(provider);
  }
  return {
    renameProfile: async (profileId: string, displayName: string): Promise<boolean> => {
      const client = options.getClient();
      const key = "rename:" + profileId;
      if (!client || !options.canMutate() || options.isBusy(key)) {
        return false;
      }
      const { agentId, isCurrent } = captureScope(client);
      const params = { agentId, profileId, displayName };
      const profile = options
        .getData()
        ?.authStatus?.providers.flatMap((provider) => provider.profiles)
        .find(
          (candidate) =>
            candidate.profileId === profileId &&
            candidate.renameSupported &&
            candidate.type !== "api_key",
        );
      const preview = profile && isModelsAuthProfileRenameParams(params);
      options.setBusy(key, true);
      if (preview) {
        options.setRenamePreview(profileId, displayName.trim());
      }
      try {
        let result: ModelAuthProfileRenameResult;
        try {
          result = await client.request<ModelAuthProfileRenameResult>(
            "models.authProfileRename",
            params,
          );
        } catch (error) {
          if (isCurrent()) {
            if (preview) {
              options.setRenamePreview(profileId, null);
            }
            showProfileActionError(error);
            invalidateModelAuthStatusRequests(client);
            const reconciliation = options.refresh(false);
            if (!(error instanceof GatewayRequestError && error.code === "INVALID_REQUEST")) {
              await reconciliation;
            }
          }
          return false;
        }
        invalidateModelAuthStatusRequests(client);
        if (!isCurrent()) {
          return false;
        }
        const data = options.getData();
        if (profile && data?.authStatus && result.profileId === profileId) {
          options.setData({ ...data, authStatus: applyProfileName(data.authStatus, result) });
        }
        if (preview) {
          options.setRenamePreview(profileId, null);
        }
        if (result.warning) {
          showProfileActionWarning(result.warning);
        }
        await options.refresh(false, (refreshed) => {
          if (!profile || !isCurrent() || result.profileId !== profileId) {
            return refreshed;
          }
          if (!refreshed || refreshed.unavailable) {
            return options.getData()?.authStatus ?? refreshed;
          }
          return result.warning
            ? applyProfileName(refreshed, result, profile.displayName ?? null)
            : refreshed;
        });
        return isCurrent();
      } finally {
        if (isCurrent()) {
          options.setBusy(key, false);
        }
      }
    },
    resetProbes(): void {
      probeEpochs = new Map();
    },
    clearProbe,
    async probe(cardId: string, providerName: string, providers: string[]) {
      const client = options.getClient();
      const key = `probe:${cardId}`;
      if (!client || !options.canMutate() || options.isBusy(key)) {
        return;
      }
      const { agentId, isCurrent } = captureScope(client);
      const isLatest = beginProbe(cardId);
      const ownsProbe = () => isCurrent() && isLatest();
      const publishResult = (result: ModelsProbeResult) => {
        if (!ownsProbe()) {
          return;
        }
        options.setProbeResult(cardId, result);
        if (result.error && result.status !== "ok") {
          showToast({
            severity: "error",
            message: t("modelProviders.probe.failed", { provider: providerName }),
          });
        }
      };
      options.setBusy(key, true);
      options.clearMessage(cardId);
      try {
        const results: ModelsProbeResult[] = [];
        for (const provider of providers) {
          if (!ownsProbe()) {
            return;
          }
          results.push(
            await client.request<ModelsProbeResult>("models.probe", { provider, agentId }),
          );
        }
        publishResult(mergeProbeResults(cardId, results));
      } catch (error) {
        publishResult({
          provider: cardId,
          status: "unknown",
          error: modelProviderErrorMessage(error),
          results: [],
        });
      } finally {
        if (ownsProbe()) {
          options.setBusy(key, false);
        }
      }
    },
    resetOrders(): void {
      // Retire queued intent, but keep the active slot until the accepted save's
      // finally releases it and drains any newer scope's order.
      pendingOrders.clear();
      options.setOrders({});
    },
    /** View callbacks for account priority. */
    orderProps: {
      onProfileOrderChange: setOrder,
      onClearConfigOrder: (cardId: string, provider: string) =>
        void clearConfigOrder(cardId, provider),
    },
    flushPendingOrders(): void {
      if (!options.canMutate()) {
        return;
      }
      for (const provider of pendingOrders.keys()) {
        void flushOrder(provider);
      }
    },
    cancelLogout(): void {
      logoutConfirmation?.abort();
    },
    async requestLogout(pending: ModelProviderPendingLogout): Promise<void> {
      const client = options.getClient();
      if (
        !client ||
        logoutConfirmation ||
        !options.canMutate() ||
        options.isBusy(`logout:${pending.cardId}`)
      ) {
        return;
      }
      // Agent changes, reconnects and navigation abort this decision before it can
      // authorize a logout under a different scope.
      const controller = new AbortController();
      logoutConfirmation = controller;
      const { isCurrent } = captureScope(client);
      const config = options.getConfig();
      const configHash = config.state.configSnapshot?.hash;
      const removingConfig = "removeConfigKey" in pending;
      const removing = "removeTargets" in pending;
      const defaults =
        "defaultModels" in pending && pending.defaultModels
          ? t("modelProviders.remove.defaults", { models: pending.defaultModels })
          : "";
      const disconnect = "disconnect" in pending ? pending.disconnect : undefined;
      const confirmed = await showConfirmDialog({
        title: removingConfig
          ? t("modelProviders.remove.title", { provider: pending.label })
          : removing
            ? t("modelProviders.remove.accessTitle", { provider: pending.label })
            : disconnect
              ? t("modelProviders.disconnect.title", { action: disconnect.label })
              : t("modelProviders.logout.title", { account: pending.label }),
        message: removingConfig
          ? [t("modelProviders.remove.config", { key: pending.removeConfigKey }), defaults]
              .filter(Boolean)
              .join(" ")
          : removing
            ? [
                pending.removeTargets.some((target) => !target.credentialType)
                  ? t("modelProviders.remove.accounts", { provider: pending.label })
                  : "",
                pending.configKey
                  ? t("modelProviders.remove.keys", { key: pending.configKey })
                  : "",
                pending.keptSource
                  ? t("modelProviders.remove.kept", { source: pending.keptSource })
                  : "",
                defaults,
              ]
                .filter(Boolean)
                .join(" ")
            : disconnect
              ? t("modelProviders.disconnect.confirm", { account: pending.label })
              : t("modelProviders.logout.confirm", { provider: pending.label }),
        confirmLabel: disconnect
          ? disconnect.label
          : t(
              removingConfig
                ? "modelProviders.remove.action"
                : removing
                  ? "modelProviders.remove.accessAction"
                  : "modelProviders.logout.action",
            ),
        danger: true,
        signal: controller.signal,
      }).finally(() => {
        logoutConfirmation = null;
      });
      if (!confirmed || controller.signal.aborted || !isCurrent() || !options.canMutate()) {
        return;
      }
      if (!removingConfig) {
        await logout(
          pending.cardId,
          removing ? pending.removeTargets : [pending.target],
          disconnect ? { account: pending.label } : undefined,
        );
        return;
      }
      const provider = pending.removeConfigKey;
      const busyKey = "logout:" + pending.cardId;
      options.setBusy(busyKey, true);
      options.clearMessage(pending.cardId);
      clearProbe(pending.cardId);
      try {
        const patched = await config.patchFromSnapshot((snapshot) => {
          const providers = asNullableRecord(asNullableRecord(snapshot.models)?.providers);
          if (
            config.state.configSnapshot?.hash !== configHash ||
            !providers ||
            !Object.hasOwn(providers, provider)
          ) {
            return { error: t("modelProviders.remove.configChanged") };
          }
          return {
            options: {
              raw: { models: { providers: { [provider]: null } } },
              note: t("modelProviders.remove.configNote", { key: provider }),
              replacePaths: collectBaseArrayPaths(
                providers[provider],
                formatConfigPatchPath("models.providers", provider),
              ),
              canDispatch: () => isCurrent() && options.hasMutationAccess(),
            },
          };
        });
        if (isCurrent()) {
          if (patched) {
            invalidateModelAuthStatusRequests(client);
            await options.refresh();
          } else if (config.state.configAutoSaveStatus === "conflict") {
            await config.refresh();
            if (isCurrent()) {
              showProfileActionError(
                config.state.lastError ?? t("modelProviders.remove.configChanged"),
              );
            }
          } else {
            showProfileActionError(config.state.lastError ?? t("modelProviders.configUnavailable"));
          }
        }
      } catch (error) {
        if (isCurrent()) {
          showProfileActionError(error);
        }
      } finally {
        if (isCurrent()) {
          options.setBusy(busyKey, false);
        }
      }
    },
    logout,
  };
}
