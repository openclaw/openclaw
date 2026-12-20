import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { JSX } from "@solidjs/web";
import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  createStore,
  onSettled,
  Show,
} from "solid-js";
import type { ControlUiSettingsSnapshot } from "../../../../src/plugin-sdk/control-ui-settings.js";
import { pathForMemoryTab, routeSearch } from "../../app-route-paths.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import { hasOperatorReadAccess, readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { DocsLink, SettingsRow } from "../../components/solid/settings-ui.tsx";
import { i18n } from "../../i18n/lib/translate.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { persistedConfigReceipt } from "../../lib/config/config-gateway-operations.ts";
import { isDefinitiveConfigMutationRejection } from "../../lib/config/config-mutation-error.ts";
import {
  currentConfigObject,
  markConfigAwaitingApply,
  resolveEditableSnapshotConfig,
} from "../../lib/config/config-state-model.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  loadPluginCatalog,
  runPluginConfigMutation,
  setPluginEnabled,
} from "../../lib/plugins/index.ts";
import { projectAgentSelection, projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { t, getLocale, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { projectMutableSource } from "../../lib/reactive/projection.ts";
import { runControlUiPluginAction } from "../../plugins/control-ui-actions.ts";
import { ControlUiSettingsPresentation } from "../../plugins/control-ui-settings-view.solid.tsx";
import { pluginPageLocation } from "../../plugins/page-location.ts";
import { memoryAddonPresentations } from "./memory-addon-presentation.ts";
import {
  memoryTabForRoute,
  resolveMemoryEngineSelection,
  selectedEngineId,
  type MemoryEngineSelection,
  type MemoryTab,
} from "./memory-schema.ts";
import {
  Memory,
  findMemoryCatalogPlugin as findMemoryPlugin,
  resolveMemoryPluginState as pluginState,
  type MemoryCatalogState as MemoryCatalog,
  type MemoryEngineOutcome,
  type MemoryPluginState,
} from "./memory.tsx";
import type { ConfigRouteData, ConfigRouteSource } from "./route-data.ts";

registerEnglishCatalog(registerSettingsEnglish);

const MEMORY_SLOT_OFF = "none";
const MEMORY_SLOT_PATH = ["plugins", "slots", "memory"];

type GatewayClient = NonNullable<ApplicationContext["gateway"]["snapshot"]["client"]>;

type CatalogConnection = {
  client: GatewayClient | null;
  connected: boolean;
  bootId: string | undefined;
};

type MemorySwitchIntent = {
  id: string;
  agentId: string;
  baseHash: string;
  restore: string | null;
  hash?: string;
  rollback?: string;
};

type MemoryAddonNotice = {
  message: string;
  bootId: string | undefined;
};

export type MemorySettingsPageProps = {
  configObject: Record<string, unknown>;
  mutationDisabled: boolean;
  pluginsHref: string;
  memoryImportHref: string;
  routeData: ConfigRouteData | null;
  admittedRoute: ConfigRouteSource;
  buildEditor: () => JSX.Element;
};

function canSwitchToKnowledge(config: Record<string, unknown>, id: string, catalog: MemoryCatalog) {
  const plugins = asNullableRecord(config.plugins);
  const entry = asNullableRecord(asNullableRecord(plugins?.entries)?.knowledge);
  const settings = asNullableRecord(entry?.config);
  const knowledge = findMemoryPlugin(catalog, "knowledge");
  return (
    /^[a-z]/.test(id) &&
    catalog.kind === "ready" &&
    catalog.mutationAllowed &&
    selectedEngineId(resolveMemoryEngineSelection(config)) === "memory-core" &&
    pluginState(catalog, findMemoryPlugin(catalog, "memory-core")) === "enabled" &&
    knowledge?.origin === "bundled" &&
    pluginState(catalog, knowledge) !== "unknown" &&
    entry?.enabled !== false &&
    !(Array.isArray(plugins?.deny) && plugins.deny.includes("knowledge")) &&
    settings?.writesEnabled !== false &&
    settings?.operatorRead !== false
  );
}

export function MemorySettingsPage(props: MemorySettingsPageProps) {
  const application = useApplication();
  const gateway = projectGateway(application.gateway);
  const agentSelection = projectAgentSelection(application.settingsAgentSelection);
  const runtime = projectRuntimeConfig(application.runtimeConfig);
  const initialCatalog: MemoryCatalog = { kind: "unavailable" };
  const catalogState: {
    value: MemoryCatalog;
    read: MemoryCatalog | Promise<MemoryCatalog>;
  } = { value: initialCatalog, read: initialCatalog };
  const catalogSource = projectMutableSource(catalogState, (state) => state);
  const catalog = createMemo(async () => catalogSource.read().read);
  let pageConnection: CatalogConnection | null = null;
  let mutationPresentationLifetime = Promise.withResolvers<void>();
  function retireMutationPresentation() {
    mutationPresentationLifetime.resolve();
    mutationPresentationLifetime = Promise.withResolvers<void>();
  }
  const catalogScope = createMemo(() => {
    catalogSource.revision();
    return pageConnection;
  });

  function createMutation<T extends string | boolean>() {
    const presentation = createMemo(() => {
      const connection = catalogScope();
      const [preview, setPreview] = createOptimistic<T>();
      const [saving, setSaving] = createOptimistic(false);
      return { connection, preview, setPreview, saving, setSaving };
    });
    const current = () => {
      const view = presentation();
      return view.connection === pageConnection ? view.preview() : undefined;
    };
    return {
      current,
      capture: presentation,
      busy: () => {
        const view = presentation();
        return view.connection === pageConnection && view.saving();
      },
      run: action(function* (
        view: ReturnType<typeof presentation>,
        value: T,
        pending: Promise<void>,
        retired: Promise<void>,
      ) {
        if (view.connection === pageConnection) {
          view.setPreview(() => value);
          view.setSaving(true);
        }
        yield Promise.race([pending, retired]);
      }),
    };
  }
  const engineMutation = createMutation<string>();
  const addonMutations = new Map(
    memoryAddonPresentations.map(({ id }) => [id, createMutation<boolean>()]),
  );

  const [upgradeNotice, setUpgradeNotice] = createSignal<{
    message: string;
    blockedHash?: string;
  }>();
  const upgradeError = createMemo(() => {
    const notice = upgradeNotice();
    return notice?.blockedHash && notice.blockedHash !== runtime.read().state.configSnapshot?.hash
      ? undefined
      : notice;
  });
  const [switching, setSwitching] = createSignal(false);
  let upgrade: AbortController | undefined;
  let switchRead: CatalogConnection | undefined;
  const [engineOutcome, setEngineOutcome] = createSignal<MemoryEngineOutcome | null>(null);

  const [addonOutcomes, setAddonOutcomes] = createStore<{
    errors: Partial<Record<string, string>>;
    notices: Partial<Record<string, MemoryAddonNotice>>;
    refreshWarnings: Partial<Record<string, string>>;
  }>({ errors: {}, notices: {}, refreshWarnings: {} });

  let settingsEpoch = 0;
  const settingsListeners = new Set<() => void>();
  function publishSettings() {
    for (const notify of settingsListeners) {
      notify();
    }
  }
  function retireSettingsReads() {
    settingsEpoch += 1;
    publishSettings();
  }

  let pagePluginGeneration: number | undefined = undefined;

  let pageCatalogRequest = 0;

  const addonNoticeOperations = new Map<string, object>();

  let active = false;

  function activeTab(routeData = props.routeData): MemoryTab {
    return memoryTabForRoute(routeData ?? {}, application?.basePath ?? "") ?? "overview";
  }

  function syncGateway(snapshot: ApplicationGatewaySnapshot) {
    const { client } = snapshot;
    if (!readGatewayOperatorAccess(snapshot).canAdmin) {
      retireMutationPresentation();
    }
    const connected = snapshot.phase === "connected";
    const readable = connected && hasOperatorReadAccess(snapshot.hello?.auth ?? null);
    const bootId = snapshot.hello?.server?.bootId;
    const generation = snapshot.pluginCapabilities?.generation;
    const pluginsChanged = generation !== pagePluginGeneration;
    pagePluginGeneration = generation;
    if (
      pageConnection?.client === client &&
      pageConnection.connected === connected &&
      pageConnection.bootId === bootId
    ) {
      if (pluginsChanged && client && readable) {
        refreshPluginReads(client, pageConnection);
      }
      return;
    }
    const connection: CatalogConnection = {
      client,
      connected,
      bootId,
    };
    retireMutationPresentation();
    pageConnection = connection;
    upgrade?.abort();
    upgrade = undefined;
    setSwitching(false);
    setUpgradeNotice(undefined);
    setEngineOutcome(null);
    setAddonOutcomes((draft) => {
      draft.refreshWarnings = {};
    });
    retireSettingsReads();
    if (!client || !readable) {
      catalogState.value = { kind: "unavailable" };
      catalogState.read = catalogState.value;
      catalogSource.publish();
      onSettled(publishSettings);
      return;
    }
    catalogState.value = { kind: "loading" };
    catalogState.read = catalogState.value;
    catalogSource.publish();
    onSettled(publishSettings);
    setAddonOutcomes((draft) => {
      for (const [pluginId, notice] of Object.entries(draft.notices)) {
        if (!notice?.bootId || notice.bootId !== bootId) {
          delete draft.notices[pluginId];
        }
      }
    });
    refreshPluginReads(client, connection);
  }

  function refreshPluginReads(client: GatewayClient, connection: CatalogConnection) {
    retireSettingsReads();
    void loadCatalog(client, connection);
  }

  async function loadCatalog(client: GatewayClient, connection: CatalogConnection) {
    const request = ++pageCatalogRequest;
    const read = (async (): Promise<MemoryCatalog> => {
      const result = await loadPluginCatalog(client);
      return {
        kind: "ready",
        plugins: result.plugins,
        mutationAllowed: result.mutationAllowed,
      };
    })();
    catalogState.read = read;
    catalogSource.publish();
    try {
      applyCatalog(connection, request, await read);
    } catch {
      applyCatalog(connection, request, { kind: "unavailable" }, read);
    }
  }

  function applyCatalog(
    connection: CatalogConnection,
    request: number,
    nextCatalog: MemoryCatalog,
    read: MemoryCatalog | Promise<MemoryCatalog> = nextCatalog,
  ) {
    if (!active || pageConnection !== connection || pageCatalogRequest !== request) {
      return;
    }
    if (nextCatalog.kind === "ready" && !nextCatalog.mutationAllowed) {
      retireMutationPresentation();
    }
    catalogState.value = nextCatalog;
    catalogState.read = read;
    catalogSource.publish();
    onSettled(publishSettings);
    void resumeMemorySwitch(connection);
  }

  function engineState(selection: MemoryEngineSelection): MemoryPluginState {
    const engineId = selectedEngineId(selection);
    return engineId === null
      ? "unknown"
      : pluginState(catalogState.value, findMemoryPlugin(catalogState.value, engineId));
  }

  function applyPluginRefreshOutcome(
    connection: CatalogConnection,
    refreshError: string | null,
    pluginId?: string,
  ) {
    if (pageConnection !== connection) {
      return;
    }
    if (!refreshError) {
      setAddonOutcomes((draft) => {
        draft.refreshWarnings = {};
      });
      if (engineOutcome()?.kind === "warning") {
        setEngineOutcome(null);
      }
      return;
    }
    const message = t("pluginsPage.configRefreshFailed", {
      error: refreshError,
    });
    if (pluginId) {
      setAddonOutcomes((draft) => {
        draft.refreshWarnings[pluginId] = message;
      });
    } else {
      setEngineOutcome({
        kind: "warning",
        message,
      });
    }
  }

  async function changeAddon(pluginId: string, enabled: boolean) {
    const addonMutation = addonMutations.get(pluginId);
    if (
      !addonMutation ||
      addonMutation.busy() ||
      props.mutationDisabled ||
      catalogState.value.kind !== "ready" ||
      !catalogCanMutate() ||
      !readGatewayOperatorAccess(application.gateway.snapshot).canAdmin
    ) {
      return;
    }
    const entry = findMemoryPlugin(catalogState.value, pluginId);
    const addonState = pluginState(catalogState.value, entry);
    const connection = pageConnection;
    const client = connection?.connected ? connection.client : null;
    if (!connection || !client || (addonState !== "enabled" && addonState !== "disabled")) {
      return;
    }
    const noticeOperation = {};
    addonNoticeOperations.set(pluginId, noticeOperation);
    setAddonOutcomes((draft) => {
      delete draft.errors[pluginId];
      delete draft.refreshWarnings[pluginId];
    });
    const view = addonMutation.capture();
    const retired = mutationPresentationLifetime.promise;
    const pending = (async () => {
      try {
        const mutation = await runPluginConfigMutation(
          application.runtimeConfig,
          client,
          async (current) => {
            const bootId = application.gateway.snapshot.hello?.server?.bootId;
            return {
              result: await setPluginEnabled(current, pluginId, enabled),
              bootId,
            };
          },
          {
            canDispatch: () => canDispatchPluginMutation(connection),
          },
        );
        const { result, bootId } = mutation.value;
        const warnings = "warnings" in result ? (result.warnings ?? []) : [];
        const notice = warnings.join(" ");
        if (addonNoticeOperations.get(pluginId) === noticeOperation) {
          if (retired === mutationPresentationLifetime.promise) {
            applyPluginRefreshOutcome(connection, mutation.refreshError, pluginId);
          }
          const currentBootId = application.gateway.snapshot.hello?.server?.bootId;
          const keepNotice =
            notice &&
            (bootId && currentBootId ? bootId === currentBootId : pageConnection === connection);
          setAddonOutcomes((draft) => {
            if (keepNotice) {
              draft.notices[pluginId] = { message: notice, bootId };
            } else {
              delete draft.notices[pluginId];
            }
          });
        }
        const currentConnection = pageConnection;
        if (currentConnection?.connected && currentConnection.client) {
          await loadCatalog(currentConnection.client, currentConnection);
        }
      } catch (error) {
        if (pageConnection === connection && retired === mutationPresentationLifetime.promise) {
          setAddonOutcomes((draft) => {
            draft.errors[pluginId] = formatUiError(error);
          });
        }
      } finally {
        if (addonNoticeOperations.get(pluginId) === noticeOperation) {
          addonNoticeOperations.delete(pluginId);
        }
      }
    })();
    await Promise.resolve();
    await addonMutation.run(view, enabled, pending, retired);
  }

  function catalogCanMutate() {
    const current = catalogState.value;
    return current.kind === "ready" && current.mutationAllowed;
  }
  function catalogBlocksMutation() {
    const current = catalogState.value;
    return current.kind === "ready" && !current.mutationAllowed;
  }
  function canDispatchPluginMutation(connection: CatalogConnection) {
    return (
      pageConnection === connection &&
      !props.mutationDisabled &&
      !catalogBlocksMutation() &&
      readGatewayOperatorAccess(application.gateway.snapshot).canAdmin
    );
  }

  async function changeEngine(engineId: string | null, currentSelection: MemoryEngineSelection) {
    if (engineMutation.busy() || props.mutationDisabled || catalogBlocksMutation()) {
      return;
    }
    if (engineId === selectedEngineId(currentSelection)) {
      if (engineId === null || engineState(currentSelection) === "enabled") {
        return;
      }
    }
    setEngineOutcome(null);
    if (!engineId) {
      application.runtimeConfig.patchForm(MEMORY_SLOT_PATH, MEMORY_SLOT_OFF);
      return;
    }
    const connection = pageConnection;
    const client = connection?.connected ? connection.client : null;
    if (!connection || !client) {
      return;
    }
    const view = engineMutation.capture();
    const retired = mutationPresentationLifetime.promise;
    const pending = (async () => {
      try {
        const mutation = await runPluginConfigMutation(
          application.runtimeConfig,
          client,
          (current) => setPluginEnabled(current, engineId, true),
          {
            canDispatch: () => canDispatchPluginMutation(connection),
          },
        );
        if (retired === mutationPresentationLifetime.promise) {
          applyPluginRefreshOutcome(connection, mutation.refreshError);
        }
        const currentConnection = pageConnection;
        if (currentConnection?.connected && currentConnection.client) {
          await loadCatalog(currentConnection.client, currentConnection);
        }
      } catch (error) {
        if (pageConnection === connection && retired === mutationPresentationLifetime.promise) {
          setEngineOutcome({
            kind: "error",
            message: formatUiError(error),
          });
        }
      }
    })();
    await Promise.resolve();
    await engineMutation.run(view, engineId, pending, retired);
  }

  function navigateTab(tab: MemoryTab | "dreams") {
    application.navigate("memory", {
      pathname: pathForMemoryTab(tab === "dreams" ? "overview" : tab, application.basePath),
    });
  }
  onSettled(() => {
    active = true;
    const unsubscribe = [
      application.gateway.subscribe(() => syncGateway(application.gateway.snapshot)),
      props.admittedRoute.subscribe(publishSettings),
      application.runtimeConfig.subscribe(() => {
        if (pageConnection) {
          void resumeMemorySwitch(pageConnection);
        }
      }),
    ];
    syncGateway(gateway.read().snapshot);
    return () => {
      retireMutationPresentation();
      upgrade?.abort();
      upgrade = undefined;
      active = false;
      pageConnection = null;
      addonNoticeOperations.clear();
      unsubscribe.forEach((stop) => stop());
    };
  });

  const engineSelection = () => resolveMemoryEngineSelection(props.configObject);
  const displayedEngineSelection = (): MemoryEngineSelection => {
    const next = engineMutation.current();
    return next !== undefined ? { kind: "pinned", pluginId: next } : engineSelection();
  };
  const agentId = () => agentSelection.read().state.selectedId;
  const offer = createMemo(() => {
    const id = agentId();
    const snapshot = gateway.read().snapshot;
    return (
      id &&
      !upgradeError()?.blockedHash &&
      readGatewayOperatorAccess(snapshot).canAdmin &&
      application.runtimeConfig.canPatch &&
      canSwitchToKnowledge(props.configObject, id, catalogSource.read().value)
    );
  });

  function upgradeTitle() {
    const error = upgradeError();
    if (!error) {
      return t("memoryPage.upgrade.title");
    }
    if (error.blockedHash) {
      return t("memoryPage.upgrade.blocked");
    }
    return t(offer() ? "memoryPage.upgrade.unsuccessful" : "memoryPage.upgrade.check");
  }

  function upgradeDescription() {
    if (switching()) {
      return null;
    }
    const error = upgradeError();
    if (error) {
      return error.message;
    }
    return (
      <>
        <span>{t("memoryPage.upgrade.description")}</span>
        <span>{t("memoryPage.upgrade.importDetails")}</span>
        <span>
          {t("memoryPage.upgrade.privateChats")}{" "}
          <DocsLink url="https://docs.openclaw.ai/plugins/knowledge">
            {t("memoryPage.upgrade.guide")}
          </DocsLink>
        </span>
      </>
    );
  }

  async function resumeMemorySwitch(connection: CatalogConnection) {
    if (
      !active ||
      pageConnection !== connection ||
      !connection.client ||
      !application.runtimeConfig.canPatch ||
      !application.runtimeConfig.state.configSnapshot?.hash ||
      !canDispatchPluginMutation(connection) ||
      switchRead === connection ||
      upgrade
    ) {
      return;
    }
    switchRead = connection;
    try {
      const { intent } = await connection.client.request<{ intent: MemorySwitchIntent | null }>(
        "memory.knowledgeImport.state",
        { operation: "read" },
      );
      if (intent && active && pageConnection === connection) {
        await switchToKnowledge(intent);
      }
    } catch {
      if (active && pageConnection === connection && !upgrade) {
        setUpgradeNotice({ message: t("memoryPage.upgrade.failed") });
      }
    } finally {
      if (switchRead === connection) {
        switchRead = undefined;
      }
    }
  }

  async function switchToKnowledge(resume?: MemorySwitchIntent) {
    const connection = pageConnection;
    const initialId = resume?.agentId ?? agentId();
    if (
      !connection?.client ||
      !initialId ||
      (!resume && !offer()) ||
      upgrade ||
      !canDispatchPluginMutation(connection)
    ) {
      return;
    }
    let id = initialId;
    const client = connection.client;
    const operation = new AbortController();
    upgrade = operation;
    setSwitching(true);
    setUpgradeNotice(undefined);
    const current = () =>
      active && pageConnection === connection && upgrade === operation && !operation.signal.aborted;
    const sameAgent = () => application.settingsAgentSelection.state.selectedId === id;
    let intent = resume;
    let failure: string | undefined;
    let blockedHash: string | undefined;
    let saveRejected = false;
    const state = async (params: Record<string, unknown>) => {
      if (!current()) {
        throw new Error("The memory settings connection ended.");
      }
      const result = await client.request<{ intent: MemorySwitchIntent | null }>(
        "memory.knowledgeImport.state",
        params,
      );
      operation.signal.throwIfAborted();
      return result;
    };
    const finish = async () => {
      if (intent) {
        await state({ operation: "finish", id: intent.id, rollback: Boolean(intent.rollback) });
        intent = undefined;
      }
    };
    const patchSettings = async (baseHash: string, memory: string | null) => {
      try {
        const { hash } = await client.request<{ hash: string }>("config.patch", {
          baseHash,
          raw: JSON.stringify({ plugins: { slots: { memory } } }),
        });
        return { hash, status: "applied" } as const;
      } catch (error) {
        const receipt = persistedConfigReceipt(error);
        if (!receipt) {
          throw error;
        }
        return {
          hash: receipt.ack.hash,
          status: receipt.deferred ? "deferred" : "failed",
        } as const;
      }
    };
    try {
      const { value: initialValue, refreshError } = await runPluginConfigMutation(
        application.runtimeConfig,
        connection.client,
        async () => {
          const snapshot = application.runtimeConfig.state.configSnapshot;
          const config = resolveEditableSnapshotConfig(snapshot);
          if (!config || !snapshot?.hash) {
            throw new Error(t("memoryPage.upgrade.failed"));
          }
          if (!intent) {
            if (!canSwitchToKnowledge(config, id, catalogState.value)) {
              throw new Error(t("memoryPage.upgrade.failed"));
            }
            if (asNullableRecord(asNullableRecord(config.gateway)?.reload)?.mode === "off") {
              blockedHash = snapshot.hash;
              failure = t("memoryPage.upgrade.restart");
              return null;
            }
            const { blocked } = await client.request<{
              blocked: "paths" | "notes" | "sessions" | null;
            }>("memory.knowledgeImport.check", {});
            if (blocked !== null) {
              blockedHash = snapshot.hash;
              failure = t(
                blocked === "paths"
                  ? "memoryPage.upgrade.paths"
                  : blocked === "sessions"
                    ? "memoryPage.upgrade.sessions"
                    : "memoryPage.upgrade.notes",
              );
              return null;
            }
            const prepared = await state({
              operation: "prepare",
              baseHash: snapshot.hash,
              agentId: id,
            });
            if (!prepared.intent) {
              throw new Error(t("memoryPage.upgrade.failed"));
            }
            intent = prepared.intent;
            id = intent.agentId;
          }
          if (
            intent.rollback ||
            intent.hash ||
            snapshot.hash !== intent.baseHash ||
            selectedEngineId(resolveMemoryEngineSelection(config)) === "knowledge"
          ) {
            return {
              status: application.runtimeConfig.state.configNeedsApply ? "deferred" : "applied",
              rollback: intent.rollback,
            } as const;
          }
          if (resume) {
            await finish();
            return null;
          }
          let saved: Awaited<ReturnType<typeof patchSettings>>;
          try {
            saved = await patchSettings(intent.baseHash, "knowledge");
          } catch (error) {
            if (!isDefinitiveConfigMutationRejection(error)) {
              throw error;
            }
            saveRejected = true;
            failure = t("memoryPage.upgrade.failed");
            return null;
          }
          const recorded = await state({ operation: "saved", id: intent.id, hash: saved.hash });
          if (!recorded.intent) {
            throw new Error(t("memoryPage.upgrade.failed"));
          }
          intent = recorded.intent;
          if (saved.status === "deferred" && current()) {
            markConfigAwaitingApply(application.runtimeConfig.state);
          }
          return { status: saved.status, rollback: intent.rollback };
        },
        { canDispatch: () => current() && canDispatchPluginMutation(connection) },
      );
      if (!current()) {
        return;
      }
      let value = initialValue;
      if (saveRejected && !refreshError) {
        const { intent: pending } = await state({ operation: "read" });
        const snapshot = application.runtimeConfig.state.configSnapshot;
        const config = resolveEditableSnapshotConfig(snapshot);
        if (pending && pending.id === intent?.id && snapshot?.hash && config) {
          intent = pending;
          if (
            pending.rollback ||
            selectedEngineId(resolveMemoryEngineSelection(config)) === "knowledge"
          ) {
            value = { status: "applied", rollback: pending.rollback };
            failure = undefined;
          } else if (!pending.hash) {
            if (snapshot.hash !== pending.baseHash) {
              failure = t("memoryPage.upgrade.changed");
            }
            await finish();
          }
        }
      }
      if (!value) {
        return;
      }
      if (refreshError) {
        throw new Error(refreshError);
      }
      const { runtimeConfig } = application;
      if (value.status === "deferred") {
        const pending = () =>
          runtimeConfig.state.configNeedsApply && !runtimeConfig.state.configSnapshot?.applyFailed;
        if (pending()) {
          const settled = Promise.withResolvers<void>();
          const stop = listen(operation.signal, "abort", () => settled.resolve());
          const unsubscribe = runtimeConfig.subscribe(() => {
            if (!pending()) {
              settled.resolve();
            }
          });
          try {
            await settled.promise;
          } finally {
            unsubscribe();
            stop();
          }
        }
        if (!current()) {
          return;
        }
      }
      const refreshedSnapshot = runtimeConfig.state.configSnapshot;
      const refreshedConfig = resolveEditableSnapshotConfig(refreshedSnapshot);
      if (!refreshedConfig || !refreshedSnapshot?.hash) {
        throw new Error(t("memoryPage.upgrade.failed"));
      }
      if (
        !value.rollback &&
        selectedEngineId(resolveMemoryEngineSelection(refreshedConfig)) !== "knowledge"
      ) {
        failure = t("memoryPage.upgrade.changed");
        await finish();
        return;
      }
      const applied =
        value.status === "applied" ||
        (value.status === "deferred" && !runtimeConfig.state.configNeedsApply);
      let reason = value.rollback;
      if (!reason && applied) {
        try {
          await application.plugins.refresh();
          if (
            !application.plugins
              .registrations("actions")
              .some(
                (entry) =>
                  entry.key === "knowledge/import-memory" && entry.value.placement === "memory",
              )
          ) {
            reason = t("memoryPage.upgrade.incomplete");
          } else {
            await runControlUiPluginAction({
              runtime: application.plugins,
              id: "knowledge/import-memory",
              placement: "memory",
              agentId: id,
              sessionKey: application.gateway.snapshot.sessionKey,
              signal: operation.signal,
              isCurrent: current,
            });
          }
        } catch (error) {
          if (!(error instanceof Error) || error.name !== "MemoryImportError") {
            throw error;
          }
          reason = formatUiError(error);
        }
      } else if (!reason) {
        reason = t("memoryPage.upgrade.deferred");
      }
      if (!current()) {
        return;
      }
      if (!reason) {
        await finish();
        if (activeTab(props.admittedRoute.read()) === "overview") {
          retireSettingsReads();
          if (!resume && sameAgent()) {
            const target = pluginPageLocation(
              application.gateway.snapshot.hello?.controlUiTabs,
              "knowledge",
              { id: "overview", params: { agent: id, view: "scribes", scribe: "memory" } },
              application.basePath,
            );
            application.navigate(target.route, target);
          }
        }
        return;
      }
      failure = t("memoryPage.upgrade.importFailed", { reason });
      if (intent) {
        const rollback = intent.rollback
          ? intent
          : (await state({ operation: "rollback", id: intent.id, reason })).intent;
        if (!rollback?.rollback) {
          throw new Error(t("memoryPage.upgrade.failed"));
        }
        intent = rollback;
        const hash = rollback.hash;
        const restored = await runPluginConfigMutation(
          application.runtimeConfig,
          connection.client,
          async () => {
            const snapshot = application.runtimeConfig.state.configSnapshot;
            const config = resolveEditableSnapshotConfig(snapshot);
            if (!config || !snapshot?.hash) {
              throw new Error(t("memoryPage.upgrade.failed"));
            }
            if (
              selectedEngineId(resolveMemoryEngineSelection(config)) ===
              (rollback.restore ?? "memory-core")
            ) {
              return { status: "applied" } as const;
            }
            if (!hash || snapshot.hash !== hash) {
              return null;
            }
            return patchSettings(hash, rollback.restore);
          },
          { canDispatch: () => current() && canDispatchPluginMutation(connection) },
        );
        failure = restored.value
          ? t(
              restored.value.status === "applied"
                ? "memoryPage.upgrade.restored"
                : "memoryPage.upgrade.restorePending",
              { reason: rollback.rollback },
            )
          : t(hash ? "memoryPage.upgrade.changed" : "memoryPage.upgrade.restoreUnconfirmed");
        await finish();
      } else {
        failure = t("memoryPage.upgrade.restoreUnconfirmed");
      }
    } catch {
      if (!current()) {
        return;
      }
      failure ??= t("memoryPage.upgrade.failed");
    } finally {
      if (current()) {
        setUpgradeNotice(failure ? { message: failure, blockedHash } : undefined);
      }
      operation.abort();
      if (upgrade === operation) {
        upgrade = undefined;
        setSwitching(false);
      }
    }
  }

  function readSettingsSnapshot(panel: "overview" | "memories"): ControlUiSettingsSnapshot | null {
    const routeData = props.admittedRoute.read();
    if (!routeData || memoryTabForRoute(routeData, application.basePath) !== panel) {
      return null;
    }
    const selection = resolveMemoryEngineSelection(
      currentConfigObject(application.runtimeConfig.state) ?? {},
    );
    const id = selectedEngineId(selection);
    const acceptedCatalog = catalogState.value;
    const entry = findMemoryPlugin(acceptedCatalog, id);
    const name = entry?.installed && entry.kind?.includes("memory") ? entry.name.trim() : undefined;
    const duplicate =
      name &&
      acceptedCatalog.kind === "ready" &&
      acceptedCatalog.plugins.some(
        (other) =>
          other.id !== id &&
          other.installed &&
          other.kind?.includes("memory") &&
          other.name.trim() === name,
      );
    return {
      agentId: application.settingsAgentSelection.state.selectedId,
      agentsLoading: application.agents.state.agentsLoading,
      agentsError: application.agents.state.agentsError,
      engine: {
        kind: selection.kind,
        id,
        ...(name ? { label: duplicate && name !== id ? `${name} (${id})` : name } : {}),
        availability:
          acceptedCatalog.kind === "ready" && id && !entry?.installed
            ? "missing"
            : engineState(selection),
      },
      connected: application.gateway.snapshot.phase === "connected",
      advertisedMethods: application.gateway.snapshot.hello?.features?.methods,
      connectionEpoch: settingsEpoch,
      routeIntent: JSON.stringify([routeData?.pathname, routeData?.search, routeData?.hash]),
      locale: getLocale(),
    };
  }

  function subscribeSettings(listener: () => void) {
    settingsListeners.add(listener);
    const stops = [agentSelection, application.gateway, runtime, application.agents, i18n].map(
      (source) => source.subscribe(listener),
    );
    return () => {
      settingsListeners.delete(listener);
      stops.forEach((stop) => stop());
    };
  }

  return (
    <openclaw-memory-settings>
      <Memory
        activeTab={activeTab()}
        onTabChange={navigateTab}
        catalog={catalog()}
        catalogScope={catalogScope()}
        addonOutcomes={addonOutcomes}
        readAddonExpected={(id) => addonMutations.get(id)?.current()}
        readAddonBusy={(id) => addonMutations.get(id)?.busy() ?? false}
        engineSelection={displayedEngineSelection()}
        enginePending={engineMutation.current() !== undefined}
        engineDisabled={props.mutationDisabled}
        engineSaving={engineMutation.busy()}
        engineOutcome={engineOutcome()}
        onEngineChange={(nextEngineId) => void changeEngine(nextEngineId, engineSelection())}
        canToggleAddons={
          !props.mutationDisabled && readGatewayOperatorAccess(gateway.read().snapshot).canAdmin
        }
        onAddonChange={(pluginId, enabled) => void changeAddon(pluginId, enabled)}
        pluginsHref={props.pluginsHref}
        memoryImportHref={props.memoryImportHref + routeSearch({ agent: agentId() })}
        canImportMemory={readGatewayOperatorAccess(gateway.read().snapshot).canAdmin}
        overview={
          <div class="memory-page__overview">
            <Show when={offer() || switching() || upgradeError()}>
              <div class="settings-page">
                <div class="settings-group memory-upgrade">
                  <SettingsRow
                    info
                    stackedOnNarrow
                    title={upgradeTitle()}
                    description={upgradeDescription()}
                    role={upgradeError() ? "alert" : "status"}
                    control={
                      <Show when={offer() || switching()}>
                        <button
                          type="button"
                          class="btn primary"
                          disabled={props.mutationDisabled || switching()}
                          onClick={() => void switchToKnowledge()}
                        >
                          {t(
                            switching()
                              ? "memoryPage.upgrade.switching"
                              : upgradeError()
                                ? "memoryPage.upgrade.retry"
                                : "memoryPage.upgrade.switch",
                          )}
                        </button>
                      </Show>
                    }
                  />
                </div>
              </div>
            </Show>
            <Show when={!switching()}>
              <ControlUiSettingsPresentation
                application={application}
                placement={{ section: "memory", panel: "overview" }}
                readSnapshot={() => readSettingsSnapshot("overview")}
                subscribe={subscribeSettings}
                navigate={navigateTab}
                refreshAgents={() => {
                  void application.agents.ensureList();
                }}
              />
            </Show>
          </div>
        }
        memories={
          <ControlUiSettingsPresentation
            application={application}
            placement={{ section: "memory", panel: "memories" }}
            readSnapshot={() => readSettingsSnapshot("memories")}
            subscribe={subscribeSettings}
            navigate={navigateTab}
            refreshAgents={() => {
              void application.agents.ensureList();
            }}
          />
        }
        editor={activeTab() === "settings" ? props.buildEditor() : null}
      />
    </openclaw-memory-settings>
  );
}
