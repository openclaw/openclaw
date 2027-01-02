import { createMemo, onSettled, Show } from "solid-js";
import { isSettingsTakeover } from "../app-navigation.ts";
import { sameRouteLocation } from "../app-route-paths.ts";
import type { ShellViewHost } from "../app/app-shell-view-state.ts";
import { isNativeEmbedHost } from "../app/native-web-chrome.ts";
import { hasOperatorReadAccess } from "../app/operator-access.ts";
import {
  currentConfigConnectionEpoch,
  currentConfigObject,
} from "../lib/config/config-state-model.ts";
import { listen } from "../lib/reactive/listener.ts";
import { SettingsTargetArrival } from "../lib/reactive/settings-target-arrival.ts";
import {
  SettingsSaveIndicator,
  type SettingsSaveIndicatorProps,
} from "./settings-save-indicator.tsx";
import type { SettingsSidebarFallbackProps } from "./settings-sidebar-lazy.tsx";
import {
  renderSettingsSidebar as SettingsSidebar,
  type SettingsSidebarProps,
} from "./settings-sidebar.tsx";

function useSaveIndicatorProps(host: () => ShellViewHost) {
  let commandLifetime = Promise.withResolvers<void>();
  const retireCommands = () => {
    commandLifetime.resolve();
    commandLifetime = Promise.withResolvers<void>();
  };
  onSettled(() => {
    const context = host().context!;
    let location = context.router.getState().location;
    let epoch = currentConfigConnectionEpoch(context.runtimeConfig.state);
    const stopRoute = context.router.subscribe(() => {
      const next = context.router.getState().location;
      if (!sameRouteLocation(next, location)) {
        location = next;
        retireCommands();
      }
    });
    const stopConfig = context.runtimeConfig.subscribe(() => {
      const next = currentConfigConnectionEpoch(context.runtimeConfig.state);
      if (next !== epoch) {
        epoch = next;
        retireCommands();
      }
    });
    const stopLifecycle = context.lifecycleAbortSignal
      ? listen(context.lifecycleAbortSignal, "abort", retireCommands)
      : undefined;
    return () => {
      commandLifetime.resolve();
      stopRoute();
      stopConfig();
      stopLifecycle?.();
    };
  });
  return createMemo<SettingsSaveIndicatorProps>(() => {
    host().shellRevision();
    const context = host().context!;
    const runtimeConfig = context.runtimeConfig.state;
    const overlaySnapshot = context.overlays.snapshot;
    const updateBusy = overlaySnapshot.updateRunning || overlaySnapshot.updateReconciliationPending;
    return {
      status: runtimeConfig.configRecoveryError
        ? "recovery"
        : !runtimeConfig.connected && runtimeConfig.configAutoSaveStatus === "paused"
          ? "idle"
          : runtimeConfig.configAutoSaveStatus,
      lastError: runtimeConfig.configRecoveryError ?? runtimeConfig.lastError,
      needsApply:
        runtimeConfig.connected &&
        runtimeConfig.configNeedsApply &&
        !runtimeConfig.configApplyPromptHeld,
      pending: runtimeConfig.connected && runtimeConfig.configAutoSaveScheduled,
      savedNotice: runtimeConfig.configSavedNotice,
      saving: runtimeConfig.configSaving,
      applying: runtimeConfig.configApplying,
      applyDisabled:
        context.runtimeConfig.canApply === false ||
        runtimeConfig.configLoading ||
        runtimeConfig.configSaving ||
        (runtimeConfig.configFormDirty && runtimeConfig.configFormMode === "raw") ||
        updateBusy,
      presentationRetired: () => {
        host().shellRevision();
        return commandLifetime.promise;
      },
      retryBlockedByGateway: context.runtimeConfig.retryBlockedByGateway,
      onRetry: () => context.runtimeConfig.retry(),
      onSave: () => context.runtimeConfig.save(),
      onReload: () => context.runtimeConfig.discardDraft(),
      onRefresh: () => context.runtimeConfig.refresh(),
      onApply: () => context.runtimeConfig.apply(),
    };
  });
}

function ShellSettingsSaveIndicator(props: { host: ShellViewHost }) {
  const indicator = useSaveIndicatorProps(() => props.host);
  return <SettingsSaveIndicator {...indicator()} />;
}

export function ShellSettingsFeedback(props: { host: ShellViewHost }) {
  return (
    <>
      <SettingsTargetArrival
        router={props.host.context!.router}
        host={() => props.host.routeOutlet}
      />
      <Show when={!isNativeEmbedHost()}>
        <ShellSettingsSaveIndicator host={props.host} />
      </Show>
    </>
  );
}

export function ShellSettingsSidebar(props: {
  host: ShellViewHost;
  sidebarProps: SettingsSidebarFallbackProps;
}) {
  const saveIndicator = useSaveIndicatorProps(() => props.host);
  const schemaReceipt = createMemo(
    () => {
      props.host.shellRevision();
      return { result: props.host.context!.runtimeConfig.schemaRead };
    },
    { equals: (left, right) => left.result === right.result },
  );
  const schemaOutcome = createMemo(() => {
    const requested = schemaReceipt().result;
    return createMemo(() => requested, { loadingValue: null });
  });
  const searchSchema = () => {
    const completed = schemaOutcome()();
    return completed?.ok ? props.host.context!.runtimeConfig.state.configSchema : null;
  };
  const searchSchemaReady = () => {
    props.host.shellRevision();
    const gateway = props.host.context!.gateway.snapshot;
    if (gateway.phase === "connected" && !hasOperatorReadAccess(gateway.hello?.auth ?? null)) {
      return true;
    }
    const completed = schemaOutcome()();
    if (completed && !completed.ok) {
      throw new Error(completed.error);
    }
    return searchSchema() !== null;
  };
  const searchParams = createMemo(() => {
    const host = props.host;
    host.shellRevision();
    const context = host.context!;
    const gateway = context.gateway.snapshot;
    return {
      query: host.settingsSearchQuery,
      openclawIdEnabled: context.config.current.openclawIdEnabled,
      schema: searchSchema(),
      value: currentConfigObject(context.runtimeConfig.state),
      uiHints: context.runtimeConfig.state.configUiHints,
      identityAvailable: Boolean(gateway.selfUser),
      multipleProfiles: gateway.hello?.policy?.hasMultipleSessionSharingIdentities === true,
      basePath: context.basePath,
      canAdmin: props.sidebarProps.canAdmin,
      nativeDeviceSettings: context.nativeDeviceSettings,
    };
  });
  const sidebarProps = createMemo<Omit<SettingsSidebarProps, "searchQuery">>(() => {
    const host = props.host;
    host.shellRevision();
    const context = host.context!;
    const gatewaySnapshot = context.gateway.snapshot;
    const config = context.config.current;
    const callbacks = host.viewCallbacks;
    return {
      ...props.sidebarProps,
      basePath: context.basePath,
      agents: context.agents.state.agentsList?.agents ?? [],
      agentRosterRead:
        !context.agents.state.agentsList && context.agents.state.agentsLoading
          ? context.agents.listRead
          : null,
      agentIdentity: context.agentIdentity,
      settingsAgentSelection:
        props.sidebarProps.activeRouteId === "settings" ||
        isSettingsTakeover(
          props.sidebarProps.activeRouteId,
          gatewaySnapshot.hello?.controlUiTabs,
          host.routeState.location,
          context.basePath,
        )
          ? context.settingsAgentSelection
          : context.agentSelection,
      activePathname: host.routeState.location?.pathname ?? "",
      activeSearch: host.routeState.location?.search ?? "",
      activeHash: host.routeState.location?.hash ?? "",
      lastError: gatewaySnapshot.lastError,
      gatewayVersion: config.serverVersion ?? gatewaySnapshot.hello?.server?.version ?? "",
      searchSchemaReady,
      onRetrySearchSchema: () => {
        void context.runtimeConfig.refreshSchema().catch(() => {});
      },
      onRetryConnect: callbacks.retryGateway,
      onNavigate: host.shellNavigation.navigate,
      onSearchQueryChange: async (nextQuery: string) => {
        host.settingsSearchQuery = nextQuery;
        if (nextQuery.trim()) {
          try {
            await Promise.all([
              context.runtimeConfig.ensureLoaded(),
              context.runtimeConfig.ensureSchemaLoaded(),
            ]);
          } catch {}
        }
      },
      saveIndicator: saveIndicator(),
    };
  });
  return (
    <SettingsSidebar
      {...sidebarProps()}
      searchQuery={props.host.settingsSearchQuery}
      searchParams={searchParams()}
      searchSchemaRequest={schemaReceipt().result}
    />
  );
}
