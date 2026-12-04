import { asNullableRecord as asConfigRecord } from "@openclaw/normalization-core/record-coerce";
import { createEffect, createMemo, createSignal, createStore, onSettled } from "solid-js";
import type * as Push from "../../../../packages/gateway-protocol/src/schema/push.js";
import { createChangeListeners } from "../../../../src/shared/listeners.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { titleForRoute } from "../../app-navigation.ts";
import { pathForRoute, sameRouteLocation } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context-types.ts";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import {
  normalizeCatalogOpenTarget,
  normalizeTextScale,
  UI_APPEARANCE_DEFAULTS,
} from "../../app/settings.ts";
import {
  loadStoredHiddenSessionCatalogIds,
  SIDEBAR_HIDDEN_SESSION_CATALOGS_CHANGED_EVENT,
  setStoredSessionCatalogHidden,
} from "../../components/app-sidebar-session-types.ts";
import { getLobsterdex, subscribeLobsterdex } from "../../components/lobster-dex.ts";
import { LOBSTER_PET_PALETTES } from "../../components/lobster-pet-palettes.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { resolveAgentAvatarUrl } from "../../lib/avatar.ts";
import { resolveControlUiServerQueueMode } from "../../lib/chat/follow-up-mode.ts";
import { configRawForDisplay } from "../../lib/config/config-draft-model.ts";
import {
  configSecretFields,
  type ConfigSecretFields,
} from "../../lib/config/config-secret-fields.ts";
import {
  currentConfigRead,
  currentDisplayRuntimeConfig,
} from "../../lib/config/config-state-model.ts";
import { modelSettingPrimary, readModelSetting } from "../../lib/model-setting.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { projectOwner, projectSource } from "../../lib/reactive/projection.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { resolveScrollBehavior } from "../../lib/scroll-behavior.ts";
import { createAppearanceCatalogs } from "./appearance-catalogs.ts";
import { createConfigPageModels } from "./config-page-models.ts";
import { createConfigPagePreferences } from "./config-page-preferences.ts";
import { isAppearanceDataTarget, loadConfigPageReads } from "./config-page-reads.ts";
import {
  configSectionKeysForPage,
  configSelectionFromSearch,
  defaultConfigSelection,
  normalizeConfigSelection,
  type ConfigSelection,
  ADVANCED_EXCLUDED_SECTIONS,
  type ConfigPageId,
} from "./config-sections.ts";
import * as themeImport from "./custom-theme-import-owner.ts";
import { importCustomThemeFromUrl } from "./custom-theme-import.ts";
import { createMediaDevicePreferences } from "./media-device-discovery.ts";
import { canonicalMemoryRouteLocation } from "./memory-schema.ts";
import {
  configTargetIdFromHash,
  type ConfigRouteData,
  type ConfigRouteSource,
} from "./route-data.ts";
import {
  buildSessionObserverTogglePatch,
  buildSessionObserverUtilityModelPatch,
  type SessionObserverModelSelection,
} from "./session-observer-settings.ts";
import { createConfigUpdatesPresentation } from "./updates-page-presentation.ts";
import { visibleConfigSchema } from "./view-schema.tsx";
import { createConfigViewState } from "./view-state.ts";
import type * as View from "./view-state.ts";

registerEnglishCatalog(registerSettingsEnglish);

const EMPTY_SESSION_CATALOG_LABELS: ReadonlyMap<string, string> = new Map();

/** Coordinates page-local drafts and requests; config and preference writes stay with their owners. */
export function createConfigPage(
  context: ApplicationContext,
  route: () => { pageId: ConfigPageId; routeData: ConfigRouteData | null },
  host: () => HTMLElement,
) {
  const agents = projectOwner(context.agents, (owner) => owner.state);
  const identities = projectOwner(context.agentIdentity, (owner) => owner);
  const applicationConfig = projectOwner(context.config, (owner) => owner.current);
  const lobsterdex = projectSource(subscribeLobsterdex, {
    read: getLobsterdex,
    subscribe: (subscribe, notify) => subscribe(notify),
    equality: "revision",
  });
  const webPush = projectOwner(context.webPush, (owner) => owner.snapshot);
  const notifications = context.nativeNotifications
    ? projectOwner(context.nativeNotifications, (owner) => owner.snapshot)
    : null;
  // Imperative owner notifications can arrive while a descendant is rendering.
  const [revision, publish] = createSignal(0, { ownedWrite: true });
  const rawSchema = createMemo(() => {
    revision();
    return context.runtimeConfig.state.configSchema;
  });
  const openclawIdEnabled = createMemo(() => applicationConfig.read().openclawIdEnabled === true);
  // Refreshing config values must not rebuild the unchanged schema's presentation tree.
  const schema = createMemo(() => visibleConfigSchema(rawSchema(), openclawIdEnabled()));
  const invalidate = () => {
    publish((value) => value + 1);
    onSettled(afterCommit);
  };
  const [presentation, setPresentation] = createStore<{
    formModes: Partial<Record<ConfigPageId, View.ConfigFormMode>>;
    selections: Partial<Record<ConfigPageId, ConfigSelection>>;
  }>({ formModes: {}, selections: {} });
  let pageId: ConfigPageId = "advanced";
  let routeData: ConfigRouteData | null = null;
  const routeListeners = createChangeListeners();
  const admittedRoute: ConfigRouteSource = {
    read: () => routeData,
    subscribe: routeListeners.subscribe,
  };
  let connected = false;
  let appearanceDataRequested = false;
  let appearanceImportRequested = false;
  const settings = () => context.theme.settings;
  const preferences = createConfigPagePreferences(context, invalidate);
  let hiddenSessionCatalogIds = loadStoredHiddenSessionCatalogIds();
  const observerModels = createConfigPageModels({
    invalidate,
    gateway: () => context.gateway,
    active: () => connected && pageId === "appearance" && appearanceDataRequested,
    selectedAgent: () => context.settingsAgentSelection.state.selectedId,
  });
  const catalogs = createAppearanceCatalogs(invalidate);
  const pluginsRead = createMemo(() => {
    revision();
    return catalogs.pluginsRead;
  });
  const sessionSourcePlugins = createMemo(async () => {
    const catalog = await pluginsRead().value;
    return catalog
      ? new Set(catalog.plugins.filter((plugin) => plugin.installed).map((plugin) => plugin.id))
      : null;
  });
  const labelsRead = createMemo(() => {
    revision();
    return catalogs.labelsRead;
  });
  const sessionCatalogLabels = createMemo(async () => {
    const catalog = await labelsRead().value;
    return catalog
      ? new Map(catalog.catalogs.map((entry) => [entry.id, entry.label]))
      : EMPTY_SESSION_CATALOG_LABELS;
  });
  const customThemeImportOwner = new themeImport.CustomThemeImportOwner(invalidate);
  let configViewState: View.ConfigViewState = createConfigViewState();
  let runtimeConfigSource: ApplicationContext["runtimeConfig"] | null = null;
  // Release command presentation before a reactive scope change can park its cleanup.
  let commandLifetime = Promise.withResolvers<void>();
  function retireCommands() {
    commandLifetime.resolve();
    commandLifetime = Promise.withResolvers<void>();
  }
  const updates = createConfigUpdatesPresentation(context);
  const mediaDeviceOwner = createMediaDevicePreferences(
    (videoDeviceId) => preferences.apply({ realtimeTalkVideoDeviceId: videoDeviceId }),
    invalidate,
  );
  const mediaDevices = mediaDeviceOwner.devices;
  let previousGateway: ApplicationContext["gateway"] | null = null;
  let previousClient: GatewayBrowserClient | null = null;
  let previousHello: unknown;
  let previousPhase: string | null = null;
  const countdown = useVisiblePoll(1_000, invalidate);
  let routeInitialized = false;
  let normalizedMemoryLocation = "";
  let targetBlockId: string | null = null;
  let scrollFrame: number | null = null;

  function nowMs() {
    revision();
    return Date.now();
  }

  function readConfigObject() {
    revision();
    const state = context.runtimeConfig.state;
    return asConfigRecord(state.configForm ?? state.configSnapshot?.config) ?? {};
  }

  function mutationDisabled() {
    const state = context.runtimeConfig.state;
    return mutationBusy() || state.configLoading || !context.runtimeConfig.canSet;
  }
  function mutationBusy() {
    revision();
    const state = context.runtimeConfig.state;
    return (
      !state.connected ||
      state.configSaving ||
      state.configApplying ||
      updates.busy() ||
      context.overlays.snapshot.updateStatusRefreshing ||
      !hasOperatorAdminAccess(context.gateway.snapshot.hello?.auth ?? null)
    );
  }
  function updateBusy() {
    revision();
    return updates.busy();
  }

  function updateRoute(nextPageId: ConfigPageId, nextRouteData: ConfigRouteData | null) {
    if (routeInitialized && nextPageId === pageId && nextRouteData === routeData) {
      return;
    }
    routeInitialized = true;
    retireCommands();
    if (pageId === "appearance" && nextPageId !== "appearance") {
      customThemeImportOwner.retireImport();
      mediaDeviceOwner.retire();
      appearanceDataRequested = false;
      appearanceImportRequested = false;
    }
    abortRequests();
    pageId = nextPageId;
    routeData = nextRouteData;
    if (pageId !== "memory") {
      normalizedMemoryLocation = "";
    } else if (routeData) {
      const routeAgentId = new URLSearchParams(routeData.search).get("agent")?.trim();
      const intent = routeData.agentSelectionIntent;
      const agentSelection = context.settingsAgentSelection;
      if (
        routeAgentId &&
        intent?.owner === agentSelection &&
        intent.revision === agentSelection.intentRevision
      ) {
        agentSelection.set(routeAgentId);
      }
      const canonical = canonicalMemoryRouteLocation(routeData, context.basePath);
      if (!canonical) {
        normalizedMemoryLocation = "";
      } else {
        const source = `${routeData.pathname}${routeData.search}${routeData.hash}`;
        // Retained Settings data can repeat while the canonical replacement loads.
        if (normalizedMemoryLocation !== source) {
          normalizedMemoryLocation = source;
          context.replace("memory", canonical);
        }
      }
    }
    const selection = routeData
      ? normalizeConfigSelection(pageId, routeData.section, null)
      : configSelectionFromSearch(pageId, globalThis.location?.search ?? "");
    setPresentation((draft) => {
      draft.selections[pageId] = selection;
    });
    if (scrollFrame !== null) {
      cancelAnimationFrame(scrollFrame);
      scrollFrame = null;
    }
    targetBlockId =
      routeData?.targetBlockId ?? configTargetIdFromHash(globalThis.location?.hash ?? "");
    appearanceDataRequested ||= pageId === "appearance" && isAppearanceDataTarget(targetBlockId);
    synchronize();
    invalidate();
    routeListeners.publish();
  }

  const hiddenSessionCatalogsChanged = () => {
    hiddenSessionCatalogIds = loadStoredHiddenSessionCatalogIds();
    synchronize();
    invalidate();
  };

  function abortRequests() {
    observerModels.retire();
    catalogs.retire();
  }

  /** Reads current owners after each publication, never copies their state into a store. */
  function synchronize() {
    if (!connected) {
      return;
    }
    const gateway = context.gateway;
    const snapshot = gateway.snapshot;
    const connectionChanged =
      gateway !== previousGateway ||
      snapshot.client !== previousClient ||
      snapshot.hello !== previousHello ||
      snapshot.phase !== previousPhase;
    if (connectionChanged) {
      retireCommands();
      abortRequests();
      observerModels.reset();
      resetConfigViewState();
      updates.reset();
      previousGateway = gateway;
      previousClient = snapshot.client;
      previousHello = snapshot.hello;
      previousPhase = snapshot.phase;
    }
    synchronizeRuntimeConfig(context.runtimeConfig);
    customThemeImportOwner.synchronize(
      gateway.connection.gatewayUrl,
      settings().customTheme?.importedAt,
    );
    observerModels.synchronize();
    catalogs.synchronize(
      pageId === "appearance" && appearanceDataRequested,
      snapshot,
      context.settingsAgentSelection.state.selectedId,
      hiddenSessionCatalogIds,
    );
    updates.synchronize(pageId);
    const campaign = context.overlays.snapshot.updateSchedule?.campaign;
    const ticking =
      pageId === "updates" &&
      (campaign?.state === "countdown" || campaign?.state === "waiting-for-idle");
    if (ticking) {
      countdown.start();
    } else {
      countdown.stop();
    }
    if (pageId === "appearance") {
      mediaDeviceOwner.load();
      if (snapshot.phase === "connected") {
        void context.agentIdentity.ensure([context.agentSelection.state.selectedId]);
      }
    }
  }

  function requestAppearanceData() {
    if (pageId === "appearance" && !appearanceDataRequested) {
      appearanceDataRequested = true;
      refresh();
    }
  }

  function requestAppearanceImport() {
    if (pageId !== "appearance" || appearanceImportRequested) {
      return;
    }
    appearanceImportRequested = true;
    synchronize();
    invalidate();
  }

  function afterCommit() {
    if (!connected || !targetBlockId || scrollFrame !== null) {
      return;
    }
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = null;
      // Settings routes share one live page; keep the document's ID lookup scoped to it.
      const target = targetBlockId ? host().ownerDocument.getElementById(targetBlockId) : null;
      if (!target || !host().contains(target)) {
        return;
      }
      target.scrollIntoView?.({ behavior: resolveScrollBehavior(), block: "start" });
      targetBlockId = null;
    });
  }

  function synchronizeRuntimeConfig(runtimeConfig: ApplicationContext["runtimeConfig"]) {
    const sourceChanged = runtimeConfig !== runtimeConfigSource;
    if (sourceChanged) {
      retireCommands();
      if (runtimeConfigSource) {
        customThemeImportOwner.retireImport();
      }
      runtimeConfigSource = runtimeConfig;
      resetConfigViewState();
    }
    const selection = presentation.selections[pageId] ?? defaultConfigSelection(pageId);
    loadConfigPageReads(runtimeConfig, pageId, selection.activeSection, {
      data: appearanceDataRequested,
      importer: appearanceImportRequested,
      sourceChanged,
    });
  }

  function resetConfigViewState() {
    // Revealed secrets and raw caches never cross a capability/source epoch.
    configViewState = createConfigViewState();
    invalidate();
  }

  function configProps() {
    revision();
    // Render the current route before its effect admits page-scoped work.
    const { pageId: renderPageId, routeData: renderRouteData } = route();
    const configObject = readConfigObject();
    const runtimeConfig = context.runtimeConfig;
    const configState = runtimeConfig.state;
    const includeSections = configSectionKeysForPage(renderPageId);
    const selection =
      presentation.selections[renderPageId] ??
      (renderRouteData
        ? normalizeConfigSelection(renderPageId, renderRouteData.section, null)
        : configSelectionFromSearch(renderPageId, globalThis.location?.search ?? ""));
    const controlUiConfig = asConfigRecord(asConfigRecord(configObject.gateway)?.controlUi);
    const agentsDefaults = asConfigRecord(asConfigRecord(configObject.agents)?.defaults);
    const utilityModel = readModelSetting(agentsDefaults?.utilityModel);
    const id = context.agentSelection.state.selectedId;
    const agent = agents.read().agentsList?.agents.find((entry) => entry.id === id);
    const unlocked = lobsterdex.read();
    const observerLifetime = commandLifetime.promise;
    const observerResult = (saved: boolean) => {
      if (!saved && observerLifetime === commandLifetime.promise && configState.lastError) {
        throw new Error(configState.lastError);
      }
      return saved;
    };
    const withConfigMutation =
      <Args extends unknown[]>(mutate: (...args: Args) => void) =>
      (...args: Args) => {
        customThemeImportOwner.retireForConfigMutation(t("common.unsavedChanges"));
        mutate(...args);
      };
    return {
      ...preferences.read(),
      raw:
        presentation.formModes[renderPageId] === "raw"
          ? configRawForDisplay(configState)
          : configState.configRaw,
      originalRaw: configState.configRawOriginal,
      valid: configState.configValid,
      issues: configState.configIssues,
      loading: configState.configLoading,
      configLoaded: configState.configSnapshot !== null,
      // config.get sends the settings document only to operator.admin; other readers get the
      // Gateway's public display projection, whose absent values are undisclosed, not unset.
      configReadAccess: !context.gateway.snapshot.hello
        ? ("pending" as const)
        : hasOperatorAdminAccess(context.gateway.snapshot.hello.auth)
          ? ("available" as const)
          : ("denied" as const),
      appearanceDataRequested,
      onAppearanceDataNeeded: requestAppearanceData,
      configRecoveryError: configState.configRecoveryError,
      configRead: currentConfigRead(configState)?.completion.promise ?? null,
      onRetryConfig: () => void runtimeConfig.refresh(),
      saving: configState.configSaving,
      applying: configState.configApplying,
      updating: updates.busy() || context.overlays.snapshot.updateStatusRefreshing,
      connected: configState.connected,
      mutationAllowed: runtimeConfig.canSet,
      openFileAllowed: runtimeConfig.canOpenFile,
      schema: schema(),
      schemaLoading: configState.configSchemaLoading,
      schemaRead: runtimeConfig.schemaRead,
      onRetrySchema: () => void runtimeConfig.refreshSchema(),
      uiHints: configState.configUiHints,
      formMode: presentation.formModes[renderPageId] ?? "form",
      rawDraftPending: configState.configFormMode === "raw" && configState.configFormDirty,
      viewState: configViewState,
      rawAvailable: Boolean(
        configState.configSnapshot?.config || configState.configForm || configState.configRaw,
      ),
      showModeToggle: renderPageId === "advanced",
      formValue: configState.configForm,
      activeSection: renderPageId === "mcp" ? "mcp" : selection.activeSection,
      activeSubsection: renderPageId === "mcp" ? null : selection.activeSubsection,
      onRawChange: withConfigMutation((next: string) => runtimeConfig.setRaw(next)),
      onFormModeChange: (mode: View.ConfigFormMode) => {
        const currentMode =
          configState.configFormMode === "raw" && configState.configFormDirty
            ? "raw"
            : (presentation.formModes[renderPageId] ?? "form");
        if (mode !== currentMode) {
          retireCommands();
        }
        setPresentation((draft) => {
          draft.formModes[renderPageId] = mode;
        });
        invalidate();
      },
      onViewStateChange: () => invalidate(),
      secretFields: configSecretFields(context) as ConfigSecretFields | undefined,
      onFormPatch: withConfigMutation((path: Array<string | number>, value: unknown) =>
        runtimeConfig.patchForm(path, value),
      ),
      onFormRemove: withConfigMutation((path: Array<string | number>) =>
        runtimeConfig.removeFormValue(path),
      ),
      onSectionChange: (section: string | null) => {
        retireCommands();
        if (renderPageId === "appearance" && section === "ui") {
          void runtimeConfig.ensureLoaded().catch(() => undefined);
          void runtimeConfig.ensureSchemaLoaded().catch(() => undefined);
        }
        setPresentation((draft) => {
          draft.selections[renderPageId] = normalizeConfigSelection(renderPageId, section, null);
        });
        invalidate();
      },
      onSubsectionChange: (section: string | null) => {
        retireCommands();
        setPresentation((draft) => {
          draft.selections[renderPageId] = {
            ...(draft.selections[renderPageId] ?? defaultConfigSelection(renderPageId)),
            activeSubsection: section,
          };
        });
        invalidate();
      },
      onSave: () => runtimeConfig.save(),
      presentationRetired: () => commandLifetime.promise,
      onRawDiscard: () => runtimeConfig.discardDraft(),
      onOpenFile: () => runtimeConfig.openFile(),
      themeCatalog: renderPageId === "appearance" ? context.theme.catalog : undefined,
      onRetryThemeCatalog: () => context.theme.retryCatalog?.(),
      hasCustomTheme: Boolean(settings().customTheme),
      customThemeLabel: settings().customTheme?.label ?? null,
      customThemeSourceUrl: settings().customTheme?.sourceUrl ?? null,
      customThemeImportUrl: customThemeImportOwner.snapshot.url,
      customThemeImportCompletion: customThemeImportOwner.completedImport,
      customThemeImportMessage: customThemeImportOwner.snapshot.message,
      customThemeImportExpanded: customThemeImportOwner.snapshot.expanded,
      onCustomThemeImportFocus: requestAppearanceImport,
      onCustomThemeImportUrlChange: (next: string) => {
        requestAppearanceImport();
        customThemeImportOwner.setUrl(next);
      },
      onImportCustomTheme: () => {
        requestAppearanceImport();
        return customThemeImportOwner.import({
          config: context.runtimeConfig.state,
          hasCustomTheme: Boolean(settings().customTheme),
          readTheme: () => settings().theme,
          load: importCustomThemeFromUrl,
          apply: (customTheme, activate) =>
            preferences.apply({ customTheme }, activate ? "custom" : settings().theme),
          messages: {
            blocked: (reason) =>
              t(reason === "loading" ? "common.loading" : "common.unsavedChanges"),
            imported: (label) => t("configPage.themeImported", { name: label }),
          },
        });
      },
      onClearCustomTheme: () => {
        customThemeImportOwner.clear({
          apply: () =>
            preferences.apply(
              { customTheme: undefined },
              settings().theme === "custom" ? "claw" : settings().theme,
            ),
          message: t("configPage.themeRemoved"),
        });
      },
      onOpenCustomThemeImport: () => {
        requestAppearanceImport();
        customThemeImportOwner.open();
      },
      tabIcon: settings().tabIcon,
      lobsterdexEnabled: context.theme.branding.lobsterdex,
      tabIconAgentAvatar: agent ? resolveAgentAvatarUrl(agent, identities.read().get(id)) : null,
      tabIconLobsters: LOBSTER_PET_PALETTES.filter((palette) => unlocked.has(palette.id)),
      textScale: settings().textScale ?? UI_APPEARANCE_DEFAULTS.textScale,
      textScaleOverridden: settings().textScale !== undefined,
      setTextScale: (value: number) =>
        preferences.apply({
          textScale:
            value === UI_APPEARANCE_DEFAULTS.textScale ? undefined : normalizeTextScale(value),
        }),
      sidebarLiveActivity:
        settings().sidebarLiveActivity ?? UI_APPEARANCE_DEFAULTS.sidebarLiveActivity,
      hiddenSessionCatalogIds,
      hiddenSessionCatalogLabels: { read: sessionCatalogLabels, scope: labelsRead().value },
      setSessionCatalogHidden: setStoredSessionCatalogHidden,
      terminalFontFamily: settings().terminalFontFamily,
      setTerminalFontFamily: (value: string | undefined) =>
        preferences.apply({ terminalFontFamily: value }),
      chatMessageMaxWidth: settings().chatMessageMaxWidth,
      chatShowTaskProgress:
        settings().chatShowTaskProgress ?? UI_APPEARANCE_DEFAULTS.chatShowTaskProgress,
      openLinksExternally: settings().openLinksExternally === true,
      openLinksInControlUiBrowser: settings().openLinksInControlUiBrowser === true,
      chatCollapseTaskProgress: settings().chatCollapseTaskProgress === true,
      showAdvancedSettings: settings().showAdvancedSettings === true,
      forceShowAdvanced: renderPageId === "advanced",
      forceAdvancedSection: renderRouteData?.advanced
        ? (renderRouteData.section ?? defaultConfigSelection(renderPageId).activeSection)
        : null,
      sessionObserverEnabled: controlUiConfig?.sessionObserver !== false,
      sessionObserverUtilityModel: modelSettingPrimary(utilityModel),
      sessionObserverResolvedModel: observerModels.resolvedModel,
      sessionObserverModels: observerModels.models,
      sessionObserverModelsScope: observerModels.scope,
      sessionObserverModelsUnavailable: observerModels.unavailable,
      sessionObserverDisabled:
        mutationBusy() || configState.configLoading || configState.configSnapshot === null,
      setSessionObserverEnabled: (enabled: boolean) =>
        runtimeConfig
          .patch({
            raw: buildSessionObserverTogglePatch(enabled),
            note: t("configView.sessionObserver.toggleNote"),
          })
          .then(observerResult),
      setSessionObserverUtilityModel: (modelSelection: SessionObserverModelSelection) => {
        const retired = commandLifetime.promise;
        return runtimeConfig
          .patch({
            raw: buildSessionObserverUtilityModelPatch(modelSelection, utilityModel),
            note: t("configView.sessionObserver.modelNote"),
            replacePaths: ["agents.defaults.utilityModel.fallbacks"],
          })
          .then(async (saved) => {
            observerResult(saved);
            if (saved && retired === commandLifetime.promise) {
              await observerModels.refreshStatus();
            }
            return saved;
          });
      },
      lobsterPetVisits: settings().lobsterPetVisits ?? UI_APPEARANCE_DEFAULTS.lobsterPetVisits,
      sessionDeleteConfirm:
        settings().sessionDeleteConfirm ?? UI_APPEARANCE_DEFAULTS.sessionDeleteConfirm,
      lobsterPetSounds: settings().lobsterPetSounds ?? UI_APPEARANCE_DEFAULTS.lobsterPetSounds,
      lobsterdexHref: pathForRoute("lobsterdex", context.basePath),
      onOpenLobsterdex: () => context.navigate("lobsterdex"),
      serverQueueMode: resolveControlUiServerQueueMode(currentDisplayRuntimeConfig(configState), {
        configNeedsApply: configState.configNeedsApply,
      }),
      catalogOpenTarget: normalizeCatalogOpenTarget(settings().catalogOpenTarget),
      pluginsHref: pathForRoute("plugin-settings", context.basePath),
      sessionSourcePlugins: { read: sessionSourcePlugins, scope: pluginsRead().value },
      microphone: {
        ...mediaDevices.microphone,
        selectedDeviceId: settings().realtimeTalkInputDeviceId ?? "",
      },
      composerHoldToRecord: settings().composerHoldToRecord !== false,
      onMicrophoneRefresh: () => void mediaDeviceOwner.refresh("microphone", true),
      onMicrophoneSelect: (deviceId: string) =>
        preferences.apply({ realtimeTalkInputDeviceId: deviceId.trim() || undefined }),
      camera: {
        ...mediaDevices.camera,
        selectedDeviceId: settings().realtimeTalkVideoDeviceId ?? "",
      },
      onCameraRefresh: () => void mediaDeviceOwner.refresh("camera", true),
      onCameraSelect: mediaDeviceOwner.selectCamera,
      gatewayUrl: context.gateway.connection.gatewayUrl,
      configPath: configState.configSnapshot?.path ?? null,
      navRootLabel: renderPageId === "advanced" ? undefined : titleForRoute(renderPageId),
      showSectionDocs: renderPageId !== "communications",
      showRootTab: !includeSections?.length,
      includeSections,
      // Advanced shows everything without a curated home elsewhere.
      excludeSections: renderPageId === "advanced" ? ADVANCED_EXCLUDED_SECTIONS : undefined,
      includeVirtualSections: renderPageId === "appearance" || renderPageId === "notifications",
      settingsLayout: renderPageId === "advanced" ? ("accordion" as const) : undefined,
      nativeNotifications: notifications?.read(),
      onNativeNotificationsRequestPermission: () =>
        context.nativeNotifications?.requestPermission(),
      onNativeNotificationsSendTest: () => context.nativeNotifications?.sendTest(),
      // Downstream equality checks need a new value for the mutable owner snapshot.
      webPush: { ...webPush.read() },
      notificationAgents: { ...agents.read() },
      onNotificationAgentsLoad: () => void context.agents.ensureList(),
      onWebPushSubscribe: () => context.webPush.run({ kind: "enable" }),
      onWebPushUnsubscribe: () => context.webPush.run({ kind: "disable" }),
      onWebPushTest: () => context.webPush.run({ kind: "test" }),
      onWebPushSetUserPreferences: (nextPreferences: Push.WebPushNotificationPreferences) =>
        context.webPush.run({ kind: "set", scope: "user", preferences: nextPreferences }),
      onWebPushSetDevicePreferences: (nextPreferences: Push.WebPushDevicePreferences) =>
        context.webPush.run({ kind: "set", scope: "device", preferences: nextPreferences }),
    };
  }
  const refresh = () => {
    synchronize();
    invalidate();
  };
  // Route changes synchronize the config owners, lazy requests, and polling.
  createEffect(route, (next) => updateRoute(next.pageId, next.routeData));
  onSettled(() => {
    // These notifications admit requests and retire connection-scoped work synchronously.
    const subscriptions = [
      context.gateway,
      context.runtimeConfig,
      context.settingsAgentSelection,
      context.agentSelection,
      context.overlays,
    ].map((source) => source.subscribe(refresh));
    // Server selection intent can change while the stored preferences stay equal.
    subscriptions.push(context.theme.subscribe(refresh));
    let location = context.router.getState().location;
    subscriptions.push(
      context.router.subscribe(() => {
        const next = context.router.getState().location;
        if (!sameRouteLocation(next, location)) {
          location = next;
          retireCommands();
        }
      }),
    );
    connected = true;
    hiddenSessionCatalogsChanged();
    subscriptions.push(
      listen(window, SIDEBAR_HIDDEN_SESSION_CATALOGS_CHANGED_EVENT, hiddenSessionCatalogsChanged),
      listen(document, "visibilitychange", synchronize),
      listen(window, "focus", synchronize),
    );
    subscriptions.push(mediaDeviceOwner.observe(context.router));
    synchronize();
    return () => {
      commandLifetime.resolve();
      subscriptions.forEach((stop) => stop());
      connected = false;
      customThemeImportOwner.retireImport();
      mediaDeviceOwner.retire();
      countdown.stop();
      abortRequests();
      if (scrollFrame !== null) {
        cancelAnimationFrame(scrollFrame);
        scrollFrame = null;
      }
      runtimeConfigSource = null;
      resetConfigViewState();
    };
  });
  return {
    admittedRoute,
    application() {
      revision();
      return context;
    },
    configProps: createMemo(configProps),
    configObject: createMemo(readConfigObject),
    nowMs,
    mutationDisabled,
    updateBusy,
    updates,
  };
}
