import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { onCleanup } from "solid-js";
import type { PluginsSetEnabledParams } from "../../../../packages/gateway-protocol/src/schema/plugins.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { t } from "../../i18n/index.ts";
import { ConfigMutationRefusedError } from "../../lib/config/config-mutation-runner.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";
import type { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import {
  inspectPlugin,
  readPluginCapabilityConsentError,
} from "../../lib/plugins/capability-consent-error.ts";
import {
  loadPluginDiscoveryDetail,
  runPluginConfigMutation,
  setPluginEnabled,
  type PluginInstallRequest,
  type PluginListResult,
  type PluginDiscoveryDetailResult,
  type PluginMutationResult,
  type PluginsInspectResult,
} from "../../lib/plugins/index.ts";
import type { PluginConsentInspectionRead, PluginConsentState } from "./consent-dialog.tsx";
import {
  describePluginInstallFailure,
  pluginInstallOperations,
  type PluginInstallProgress,
} from "./install-progress.ts";
import { pluginRowKey, type PluginRowMessage } from "./plugin-row-message.tsx";
import {
  installRequestForDiscoveryDetail,
  type PluginMutationAction,
} from "./plugins-page-model.ts";

export type PluginMutationPresentation = {
  scope: GatewayConnectionScope;
  rowKey: string;
  action: Exclude<PluginMutationAction, "install">;
  result: Promise<void>;
};

export function pluginMutationWarnings(
  result: Pick<PluginMutationResult, "warnings">,
  refreshError: string | null,
): PluginRowMessage | null {
  const warnings = [
    ...(result.warnings ?? []).map((warning) => formatUiExternalText(warning)),
    refreshError ? t("pluginsPage.configRefreshFailed", { error: refreshError }) : null,
  ].filter(Boolean);
  return warnings.length ? { kind: "warning", text: warnings.join("\n") } : null;
}

function pluginRuntimeFailureText(details: Record<string, unknown> | undefined, text: string) {
  const phase =
    asOptionalRecord(details?.runtimeAttempt)?.phase ?? asOptionalRecord(details?.runtime)?.phase;
  return typeof phase === "string"
    ? [text, t("pluginsPage.runtimeFailurePhase", { phase: formatUiExternalText(phase) })]
        .filter(Boolean)
        .join("\n")
    : text;
}

export function createPluginsConsent(host: {
  gateway: GatewayPageBinding;
  getContext: () => ApplicationContext;
  getResult: () => PluginListResult | null;
  getCatalogDetail?: () => PluginDiscoveryDetailResult | null;
  canMutate: () => boolean;
  isBusy: (rowKey: string) => boolean;
  setBusy: (rowKey: string, action: PluginMutationAction | null) => void;
  setMessage: (rowKey: string, message: PluginRowMessage | null) => void;
  getMessages: () => Readonly<Record<string, PluginRowMessage>>;
  clearPageNotice: () => void;
  closeDetails: () => void;
  applyMutationResult: (result: PluginMutationResult) => void;
  refreshCatalogAfterMutation: (client: GatewayBrowserClient) => Promise<void>;
  presentMutation: (mutation: PluginMutationPresentation) => Promise<void>;
  onChange: () => void;
  onMutationSuccess?: (result: PluginMutationResult, rowKey: string) => Promise<void>;
  onConsentDismiss?: () => void;
}) {
  const installations = pluginInstallOperations(host.getContext().gateway);
  const stopInstallations = installations.subscribe(host.onChange);
  const state: {
    consent: PluginConsentState | null;
    inspection: PluginsInspectResult | null;
    inspectionLoading: boolean;
    inspectionError: string | null;
    inspectionRead: PluginConsentInspectionRead | null;
    installProgress: ReadonlyMap<string, PluginInstallProgress>;
  } = {
    consent: null,
    inspection: null,
    inspectionLoading: false,
    inspectionError: null,
    inspectionRead: null,
    installProgress: installations.progress,
  };
  onCleanup(() => {
    retireInspection();
    state.consent = null;
    mutationTokens.clear();
    stopInstallations();
    installPolicyScopes.clear();
  });
  let nextMutationToken = 0;
  let catalogInstallGeneration = 0;
  let inspectionCompletion: PromiseWithResolvers<string | null> | null = null;
  const mutationTokens = new Map<string, number>();
  // Warning acknowledgement belongs to the connection that admitted the install.
  const installPolicyScopes = new Map<string, GatewayConnectionScope>();

  function getActiveInstall(rowKey: string): PluginInstallProgress | undefined {
    const direct = state.installProgress.get(rowKey);
    if (direct && direct.finishedAt === undefined) {
      return direct;
    }
    // Inventory can publish the installed identity before the install RPC settles.
    // Reuse its catalog relation so presentation and mutation admission keep one owner.
    // A persisted receipt already knows its runtime target even before inventory catches up.
    for (const entry of state.installProgress.values()) {
      if (
        entry.finishedAt === undefined &&
        entry.savedPluginId &&
        pluginRowKey(entry.savedPluginId) === rowKey
      ) {
        return entry;
      }
    }
    const plugin = host.getResult()?.plugins.find((entry) => pluginRowKey(entry.id) === rowKey);
    const progress = plugin?.catalogId
      ? state.installProgress.get(`install:${plugin.catalogId}`)
      : undefined;
    return progress?.finishedAt === undefined ? progress : undefined;
  }

  async function runMutation<Result>(
    rowKey: string,
    mutate: (client: GatewayBrowserClient) => Promise<Result>,
    onSuccess: (
      result: Result,
      refreshError: string | null,
      client: GatewayBrowserClient,
      isLatest: () => boolean,
    ) => Promise<void>,
    options: {
      action: PluginMutationAction;
      canDispatch?: () => boolean;
      confirm?: () => Promise<boolean>;
      preserveMessageWhilePending?: boolean;
    },
    onError: (
      error: unknown,
      scope: GatewayConnectionScope,
      isCurrent: () => boolean,
    ) => void | Promise<void> = (error) => {
      host.setMessage(rowKey, { kind: "error", text: formatUiError(error) });
    },
  ): Promise<void> {
    const scope = host.gateway.capture();
    const canDispatch = () =>
      host.canMutate() && !getActiveInstall(rowKey) && options.canDispatch?.() !== false;
    if (!scope || !canDispatch() || host.isBusy(rowKey)) {
      return;
    }
    if (
      options.confirm &&
      (!(await options.confirm()) ||
        !host.gateway.isCurrent(scope) ||
        !canDispatch() ||
        host.isBusy(rowKey))
    ) {
      return;
    }
    // Confirmation, config queue, and request share the captured Gateway epoch and client.
    host.clearPageNotice();
    const mutationToken = ++nextMutationToken;
    mutationTokens.set(rowKey, mutationToken);
    const isCurrent = () =>
      host.gateway.isCurrent(scope) && mutationTokens.get(rowKey) === mutationToken;
    const isLatest = () => isCurrent() && nextMutationToken === mutationToken;
    host.setBusy(rowKey, options.action);
    if (!options.preserveMessageWhilePending) {
      host.setMessage(rowKey, null);
    }
    const result = (async () => {
      try {
        const mutation = await runPluginConfigMutation(
          host.getContext().runtimeConfig,
          scope.client,
          mutate,
          { canDispatch: () => isCurrent() && canDispatch() },
        );
        if (isCurrent()) {
          await onSuccess(mutation.value, mutation.refreshError, scope.client, isLatest);
        }
      } catch (error) {
        if (isCurrent()) {
          await onError(error, scope, isCurrent);
        }
      } finally {
        if (mutationTokens.get(rowKey) === mutationToken) {
          mutationTokens.delete(rowKey);
          host.setBusy(rowKey, null);
        }
      }
    })();
    if (options.action === "install") {
      await result;
    } else {
      await host.presentMutation({ scope, rowKey, action: options.action, result });
    }
  }

  function close(continuing = false): void {
    retireInspection();
    state.consent = null;
    state.inspection = null;
    state.inspectionLoading = false;
    state.inspectionError = null;
    if (!continuing) {
      host.onConsentDismiss?.();
    }
    host.onChange();
  }

  function retireInspection(): void {
    // Closing or replacing the modal releases presentation before its RPC settles.
    inspectionCompletion?.resolve(null);
    inspectionCompletion = null;
    state.inspectionRead = null;
  }

  async function inspect(): Promise<void> {
    const consent = state.consent;
    const scope = host.gateway.capture();
    if (!consent?.pluginId || !scope) {
      return;
    }
    retireInspection();
    const completion = Promise.withResolvers<string | null>();
    inspectionCompletion = completion;
    state.inspectionRead = { result: completion.promise };
    state.inspectionLoading = true;
    state.inspectionError = null;
    host.onChange();
    let error: string | null = null;
    try {
      const inspection = await inspectPlugin(scope.client, consent.pluginId);
      if (host.gateway.isCurrent(scope) && state.consent === consent) {
        state.inspection = inspection;
      }
    } catch (cause) {
      if (host.gateway.isCurrent(scope) && state.consent === consent) {
        error = state.inspectionError = formatUiError(cause);
      }
    } finally {
      if (host.gateway.isCurrent(scope) && state.consent === consent) {
        state.inspectionLoading = false;
        host.onChange();
      }
      completion.resolve(error);
    }
  }

  async function reconcileCommittedFailure(
    keys: string[],
    message: PluginRowMessage,
    client: GatewayBrowserClient,
    isCurrent: () => boolean,
  ): Promise<void> {
    for (const key of keys) {
      host.setMessage(key, message);
    }
    const refreshConfig = host.getContext().runtimeConfig.refresh();
    const [configRefresh] = await Promise.allSettled([
      refreshConfig,
      isCurrent() ? host.refreshCatalogAfterMutation(client) : Promise.resolve(),
    ]);
    if (isCurrent() && configRefresh.status === "rejected") {
      for (const key of new Set(keys)) {
        if (host.getMessages()[key] === message) {
          const refreshFailure = t("pluginsPage.configRefreshFailed", {
            error: formatUiError(configRefresh.reason),
          });
          host.setMessage(key, {
            ...message,
            ...(message.activationFailure
              ? { refreshFailure }
              : { text: `${message.text}\n${refreshFailure}` }),
          });
        }
      }
    }
  }

  async function mutateInstalledPlugin(
    pluginId: string,
    action: "enable" | "disable",
    rowKey = pluginRowKey(pluginId),
    options: Pick<PluginsSetEnabledParams, "acknowledgeCapabilities"> = {},
  ): Promise<void> {
    await runMutation(
      rowKey,
      (client) => setPluginEnabled(client, pluginId, action === "enable", options),
      async (result, refreshError, client) => {
        host.applyMutationResult(result);
        host.setMessage(rowKey, pluginMutationWarnings(result, refreshError));
        await host.onMutationSuccess?.(result, rowKey);
        await host.refreshCatalogAfterMutation(client);
      },
      { action },
      async (error, scope, isCurrent) => {
        const details =
          error instanceof GatewayRequestError ? asOptionalRecord(error.details) : undefined;
        const runtime = asOptionalRecord(details?.runtime);
        const consent = readPluginCapabilityConsentError(error);
        if (action !== "disable" && runtime?.committed !== true && consent && host.canMutate()) {
          if (!host.canMutate()) {
            return;
          }
          const consentPluginId = consent.pluginId;
          const plugin = host.getResult()?.plugins.find((entry) => entry.id === consentPluginId);
          host.closeDetails();
          retireInspection();
          state.inspection = null;
          state.inspectionError = null;
          state.inspectionLoading = true;
          state.consent = {
            intent: { kind: action, pluginId, rowKey },
            pluginId: consentPluginId,
            fallback: {
              name: plugin?.name ?? consentPluginId,
              ...(plugin?.version ? { version: plugin.version } : {}),
              ...(plugin?.origin === "official" ? { official: true } : {}),
            },
            ...(consent ? { details: consent } : {}),
          };
          host.onChange();
          void inspect();
          return;
        }
        const savedInstall = host.getMessages()[rowKey]?.savedInstall;
        const message: PluginRowMessage = {
          kind: "error",
          ...(savedInstall ? { savedInstall } : {}),
          text: pluginRuntimeFailureText(details, formatUiError(error)),
        };
        if (runtime?.committed === true) {
          // A published generation survives this failure even when its event was missed.
          await reconcileCommittedFailure([rowKey], message, scope.client, isCurrent);
        } else {
          host.setMessage(rowKey, message);
        }
      },
    );
  }
  async function runInstall(
    request: PluginInstallRequest,
    installIdentity: string,
    retryReceipt?: PluginInstallProgress,
  ): Promise<void> {
    const previous = state.installProgress.get(installIdentity);
    if (
      previous &&
      previous !== retryReceipt &&
      !(request.acknowledgeInstallPolicyWarning && !previous.failure)
    ) {
      return;
    }
    const installed = host
      .getResult()
      ?.plugins.find(
        (plugin) =>
          plugin.installed &&
          (request.source === "official" || request.source === "bundled"
            ? plugin.id === request.pluginId
            : request.source === "clawhub"
              ? plugin.packageName === request.packageName
              : "expectedPluginId" in request && plugin.id === request.expectedPluginId),
      );
    const messages = host.getMessages();
    const saved =
      messages[installIdentity] ?? (installed ? messages[pluginRowKey(installed.id)] : undefined);
    if (
      saved?.savedInstall ||
      previous?.savedPluginId ||
      (retryReceipt && (installed || previous !== retryReceipt))
    ) {
      return;
    }
    const confirmedScope = installPolicyScopes.get(installIdentity);
    installPolicyScopes.delete(installIdentity);
    if (
      request.acknowledgeInstallPolicyWarning &&
      (!confirmedScope || !host.gateway.isCurrent(confirmedScope))
    ) {
      host.setMessage(installIdentity, {
        kind: "error",
        text: t("pluginsPage.installDestinationChanged"),
      });
      return;
    }
    // The Gateway owns artifact acceptance and validation within this install request.
    await runMutation(
      installIdentity,
      async (client) => {
        const scope = host.gateway.capture();
        const result = await installations.run(client, request, installIdentity);
        if (scope && host.gateway.isCurrent(scope)) {
          host.applyMutationResult(result);
        }
        return result;
      },
      async (result, refreshError, client) => {
        const installedPluginKey = pluginRowKey(result.plugin.id);
        if (installedPluginKey !== installIdentity) {
          host.setMessage(installIdentity, null);
        }
        host.setMessage(installedPluginKey, pluginMutationWarnings(result, refreshError));
        await host.onMutationSuccess?.(result, installIdentity);
        await host.refreshCatalogAfterMutation(client);
      },
      {
        action: "install",
        canDispatch: () => state.installProgress.get(installIdentity) === previous,
        preserveMessageWhilePending: request.acknowledgeInstallPolicyWarning === true,
      },
      async (error, scope, isCurrent) => {
        // The updater interlock refused the write before any install request was sent.
        if (error instanceof ConfigMutationRefusedError && error.reason === "suspended") {
          host.setMessage(installIdentity, {
            kind: "error",
            text: t("pluginsPage.installBlockedByUpdate"),
          });
          return;
        }
        const { details, policyWarning, savedInstall, failure } = describePluginInstallFailure(
          error,
          request,
        );
        if (savedInstall) {
          const pluginId = savedInstall;
          const key = pluginRowKey(pluginId);
          const runtime = asOptionalRecord(details?.runtime);
          const catalog = host.getCatalogDetail?.()?.plugin;
          const name =
            host.getResult()?.plugins.find((entry) => entry.id === pluginId)?.name ??
            (catalog && installIdentity === `install:${catalog.id}`
              ? catalog.catalog.name
              : undefined);
          const cause =
            typeof runtime?.failureCause === "string"
              ? formatUiExternalText(runtime.failureCause)
              : failure.detail;
          const message: PluginRowMessage = {
            kind: "error",
            savedInstall: pluginId,
            ...(runtime?.committed === false
              ? {
                  title: name
                    ? t("pluginsPage.installSavedNotApplied", { name })
                    : t("pluginsPage.installProgress.saved.title"),
                  activationFailure: {
                    name,
                    cause,
                    detail:
                      typeof runtime.failureCause === "string" &&
                      runtime.failureCause.trim() === cause
                        ? cause
                        : undefined,
                    generation:
                      typeof runtime.generation === "number" ? runtime.generation : undefined,
                  },
                  text: cause,
                }
              : {
                  text: pluginRuntimeFailureText(
                    details,
                    t("pluginsPage.installSaved", {
                      name: name ?? pluginId,
                      error: failure.detail,
                    }),
                  ),
                }),
          };
          // Persistence is independent of runtime publication. Do not offer an install retry
          // while the authoritative reads catch up or fail after this saved outcome.
          await reconcileCommittedFailure([installIdentity, key], message, scope.client, isCurrent);
          return;
        }
        if (policyWarning) {
          installPolicyScopes.set(installIdentity, scope);
          host.setMessage(installIdentity, {
            kind: "warning",
            text: policyWarning.reason,
            installPolicyWarning: { details: policyWarning, request },
          });
          return;
        }
        host.setMessage(installIdentity, {
          kind: "error",
          text: [failure.recovery, failure.detail].filter(Boolean).join("\n"),
        });
      },
    );
  }

  async function retryInstall(this: void, installIdentity: string): Promise<void> {
    const receipt = state.installProgress.get(installIdentity);
    const retry = receipt?.retry;
    if (!receipt || !retry) {
      return;
    }
    if (retry.kind === "install") {
      await runInstall(retry.request, installIdentity, receipt);
      return;
    }
    const { pluginId } = retry;
    const installedKey = pluginRowKey(pluginId);
    await runMutation(
      installIdentity,
      (client) => installations.reload(client, installIdentity, receipt),
      async (result, refreshError, client) => {
        const message = pluginMutationWarnings(
          {
            warnings: [
              ...(result.warnings ?? []),
              ...(result.restartRequired ? [t("labsPage.restartRequired")] : []),
            ],
          },
          refreshError,
        );
        // A reload result has no inventory row: don't synthesize enablement or activation.
        const savedMessage: PluginRowMessage = {
          ...(message ?? { kind: "info", text: t("pluginsPage.installProgress.saved.title") }),
          savedInstall: pluginId,
        };
        host.setMessage(installedKey, message && savedMessage);
        host.setMessage(installIdentity, savedMessage);
        await host.refreshCatalogAfterMutation(client);
      },
      {
        action: "install",
        preserveMessageWhilePending: true,
        canDispatch: () =>
          state.installProgress.get(installIdentity) === receipt &&
          (installIdentity === installedKey || !host.isBusy(installedKey)) &&
          !getActiveInstall(installedKey),
      },
      async (error, scope, isCurrent) => {
        if (
          error instanceof ConfigMutationRefusedError &&
          state.installProgress.get(installIdentity) !== receipt
        ) {
          return;
        }
        await reconcileCommittedFailure(
          [installIdentity, installedKey],
          {
            kind: "error",
            savedInstall: pluginId,
            text: formatUiError(error),
          },
          scope.client,
          isCurrent,
        );
      },
    );
  }

  async function installCatalogEntry(this: void, id: string): Promise<void> {
    const scope = host.gateway.capture();
    const key = `install:${id}`;
    if (!scope || !host.canMutate() || host.isBusy(key)) {
      return;
    }
    // Detail's existing install action may retry an unsaved attempt, never reinstall a saved one.
    const receipt = state.installProgress.get(key);
    if (receipt) {
      if (receipt.retry?.kind === "install") {
        await retryInstall(key);
      }
      return;
    }
    const generation = ++catalogInstallGeneration;
    host.setBusy(key, "install");
    try {
      const selected = host.getCatalogDetail?.();
      const result =
        selected?.plugin.id === id ? selected : await loadPluginDiscoveryDetail(scope.client, id);
      if (!host.gateway.isCurrent(scope) || generation !== catalogInstallGeneration) {
        return;
      }
      const request = installRequestForDiscoveryDetail(result);
      host.setBusy(key, null);
      if (request) {
        await runInstall(request, key);
      } else {
        host.setMessage(key, {
          kind: "warning",
          text: t("pluginsPage.installAvailabilityChanged"),
        });
      }
    } catch (error) {
      if (host.gateway.isCurrent(scope) && generation === catalogInstallGeneration) {
        host.setMessage(key, { kind: "error", text: formatUiError(error) });
      }
    } finally {
      if (host.gateway.isCurrent(scope)) {
        host.setBusy(key, null);
      }
    }
  }

  return {
    read: () => state,
    getActiveInstall,
    reset(): void {
      catalogInstallGeneration += 1;
      close();
      mutationTokens.clear();
      installPolicyScopes.clear();
    },
    reconcileInstallMessages(result: PluginListResult | null): Record<string, PluginRowMessage> {
      const messages = { ...host.getMessages() };
      const previous = host.getResult();
      // Page-local messages may be gone after navigation; the application-scoped
      // receipt must still retire when inventory confirms a later removal.
      if (result && previous) {
        for (const [key, progress] of state.installProgress) {
          const id = progress.savedPluginId;
          if (
            id &&
            progress.finishedAt !== undefined &&
            previous.plugins.some((plugin) => plugin.id === id && plugin.installed) &&
            !result.plugins.some((plugin) => plugin.id === id && plugin.installed)
          ) {
            installations.clearFinished(key);
          }
        }
      }
      for (const [key, message] of Object.entries(messages)) {
        const id = message.savedInstall;
        if (!id) {
          continue;
        }
        const installed = result?.plugins.find((plugin) => plugin.id === id && plugin.installed);
        const recovered =
          installed?.runtime?.state === "active" &&
          message.activationFailure?.generation !== undefined &&
          result?.generation !== undefined &&
          result.generation > message.activationFailure.generation;
        // Inventory takes ownership of a saved install and its later removal. Retire only
        // finished attempts; an active install still owns progress until its final response.
        if (
          installed ||
          (result && previous?.plugins.some((plugin) => plugin.id === id && plugin.installed))
        ) {
          const progress = state.installProgress.get(key);
          // Presence confirms persistence, not a successful activation. Keep this recovery
          // across inventory publication, but never across the plugin's known removal.
          if (
            installed &&
            !recovered &&
            (progress?.retry?.kind === "reload" || progress?.operation === "reload")
          ) {
            continue;
          }
          if (progress?.finishedAt !== undefined) {
            installations.clearFinished(key);
          }
          if (
            !installed ||
            recovered ||
            (message.kind !== "warning" && (key !== pluginRowKey(id) || message.kind === "info"))
          ) {
            delete messages[key];
          }
        }
      }
      return messages;
    },
    runMutation,
    close,
    inspect,
    confirm(): void {
      const intent = state.consent?.intent;
      const reviewToken = state.inspection?.reviewToken;
      if (!intent || state.inspectionLoading || state.inspectionError || !reviewToken) {
        return;
      }
      close(true);
      void mutateInstalledPlugin(intent.pluginId, intent.kind, intent.rowKey, {
        acknowledgeCapabilities: { reviewToken },
      });
    },
    install: (request: PluginInstallRequest, identity: string) => runInstall(request, identity),
    retryInstall,
    installCatalogEntry,
    invalidateCatalogInstall(this: void) {
      catalogInstallGeneration += 1;
    },
    mutateInstalledPlugin,
  };
}
