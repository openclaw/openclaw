import type { JSX } from "@solidjs/web";
import {
  createMemo,
  createSignal,
  Errored,
  isPending,
  latest,
  lazy,
  Loading,
  onSettled,
  Show,
} from "solid-js";
import type { PluginsSkillsReadParams } from "../../../../packages/gateway-protocol/src/schema/plugin-skills.ts";
import { normalizeToolPolicyName } from "../../../../src/agents/tool-policy-shared.js";
import {
  pathForPluginCatalogEntry,
  pathForPluginSettings,
  pathForRoute,
} from "../../app-route-paths.ts";
import { ShellComponentBoundary } from "../../app/app-shell-component-boundary.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import {
  SettingsLoadingSkeleton,
  SettingsPage,
  SettingsPageHeader,
} from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import {
  currentConfigRead,
  resolveEditableSnapshotConfig,
} from "../../lib/config/config-state-model.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { observeResize } from "../../lib/reactive/observers.ts";
import { PluginCatalogFilterMenu } from "./catalog-filter-menu.tsx";
import { renderPluginCatalogResults as PluginCatalogResults } from "./catalog-results.tsx";
import "./custom-elements.ts";
import { renderPluginConsentDialog as PluginConsentDialog } from "./consent-dialog.tsx";
import { pluginDetailLocation, type InstalledPluginDetailTab } from "./detail-tabs.ts";
import { clearPluginDiscoveryFilters, selectPluginDiscoveryShelf } from "./discovery-selection.ts";
import {
  pluginRowKey,
  renderPluginRowMessage as PluginRowMessageView,
} from "./plugin-row-message.tsx";
import { PluginsHubHeader } from "./plugins-hub-header.tsx";
import { pluginsHubPanel, type PluginsHubTab } from "./plugins-hub.ts";
import { installRequestForDiscoveryDetail } from "./plugins-page-model.ts";
import type { PluginsPageModel } from "./plugins-page.ts";
import { PluginArtTile } from "./presentation.tsx";
import { renderPluginSettingsInventory as PluginSettingsInventory } from "./settings-inventory.tsx";
import { pluginToolBlockEntries } from "./settings-model.ts";
import { PluginRetryError } from "./settings-retry-error.tsx";
import type { PluginSettingsTab } from "./settings-view.tsx";
import { PluginSkillPreview, renderPluginSkillsSection } from "./skill-preview.tsx";

const WizardLogin = lazy(() => import("../../components/wizard-login-controller.tsx"), {
  export: "WizardLogin",
});
const PluginSettingsDetail = lazy(() => import("./settings-view.tsx"), {
  export: "renderPluginSettingsDetail",
});
const PluginCatalogDetail = lazy(() => import("./catalog-detail.tsx"), {
  export: "renderPluginCatalogDetail",
});

function LoadPluginToolBlocks(props: { load: () => void }) {
  onSettled(() => props.load());
  return null;
}

function PluginDetailBoundary(props: { children: JSX.Element; onRetry: () => void }) {
  return (
    <Errored
      fallback={(error, reset) => (
        <SettingsPage carapace>
          <PluginRetryError
            error={formatUiError(error())}
            onRetry={() => {
              props.onRetry();
              reset();
            }}
          />
        </SettingsPage>
      )}
    >
      <Loading
        fallback={
          <SettingsPage carapace>
            <SettingsLoadingSkeleton rows={5} carapace />
          </SettingsPage>
        }
      >
        {props.children}
      </Loading>
    </Errored>
  );
}

export function PluginsPageView(props: { page: PluginsPageModel }) {
  const [query, setQuery] = createSignal("");
  const page = () => {
    props.page.read();
    return props.page;
  };
  const installPaused = () => {
    const update = page().context.overlays.snapshot;
    return update.updateRunning || update.updateReconciliationPending;
  };
  const hasInventory = createMemo(() => page().state.result !== null);
  const pluginSettingsLocation = (pluginId: string) => ({
    pathname: pathForPluginSettings(pluginId, page().context.basePath),
    search: "?view=settings&from=plugins",
  });
  const discovery = createMemo(() => ({
    ...page().discovery.read(),
  }));
  const discoveryListHref = () => {
    const location = page().discoveryListLocation(discovery());
    return `${location.pathname}${location.search}`;
  };
  let catalogPanel!: HTMLDivElement;
  let installedOrigin: { id: string; epoch: number } | undefined;
  let returnPosition: { top: number; selection: string } | undefined;
  const catalogSelection = () => {
    const state = discovery();
    return JSON.stringify([
      page().gateway.epoch,
      state.intent,
      state.category,
      state.capabilities,
      state.query,
    ]);
  };
  function RestoreCatalogScroll() {
    onSettled(() => {
      const saved = returnPosition;
      returnPosition = undefined;
      const viewport = catalogPanel.closest<HTMLElement>(".content");
      if (!saved || !viewport) {
        return undefined;
      }
      const stop = observeResize([catalogPanel], () => {
        if (saved.selection !== catalogSelection()) {
          stop();
        } else if (viewport.scrollHeight - viewport.clientHeight >= saved.top) {
          viewport.scrollTop = saved.top;
          stop();
        }
      });
      return stop;
    });
    return null;
  }
  const onOpenSkill = (
    request: PluginsSkillsReadParams,
    identity: { description?: string; publisher?: string },
  ) => void page().skillPreview.open(request, identity);
  const actions = {
    openPluginCatalog: () => {
      page().context.navigate("plugins", {
        pathname: pathForRoute("plugins", page().context.basePath),
        search: "",
      });
    },
    openPluginSettings: (pluginId: string | null) => {
      page().context.navigate("plugin-settings", {
        pathname: pluginId
          ? pathForPluginSettings(pluginId, page().context.basePath)
          : pathForRoute("plugin-settings", page().context.basePath),
        search: "",
      });
    },
    retryConfigRead: () => {
      void page().context.runtimeConfig.refresh();
      void page().context.runtimeConfig.refreshSchema();
    },
    closeSettingsDetail: (parentRoute: "plugins" | "plugin-settings") => {
      page().setState({ detail: null, installedDetailTab: "readme" });
      page().context.navigate(parentRoute, {
        pathname: pathForRoute(parentRoute, page().context.basePath),
      });
    },
    selectInstalledDetailTab: (tab: InstalledPluginDetailTab) => {
      const pluginId = page().state.detail?.pluginId;
      if (tab === "configuration" && page().surface === "discovery" && pluginId) {
        page().context.navigate("plugin-settings", pluginSettingsLocation(pluginId));
        return;
      }
      page().setState({ installedDetailTab: tab });
      page().context.navigate(
        page().surface === "discovery" ? "plugins" : "plugin-settings",
        pluginDetailLocation(page().routeData?.location, tab === "configuration"),
      );
    },
    selectSettingsTab: (tab: PluginSettingsTab) => {
      page().setSettingsTab(tab);
      page().context.replace("plugin-settings", {
        pathname: pathForRoute("plugin-settings", page().context.basePath),
        search: tab === "advanced" ? "?tab=advanced" : "",
      });
    },
  };
  const ask = createMemo(() => {
    page().help.update({
      connected: page().gateway.connected,
      result: page().state.result,
      detail: page().state.detail,
      catalogDetail: page().state.catalogDetail,
    });
    return page().help?.available ? page().help.ask : undefined;
  });
  const onAskPlugin = createMemo(() => {
    const staticAsk = ask();
    return staticAsk ? () => void staticAsk() : undefined;
  });
  const configState = () => page().context.runtimeConfig.state;
  const detailPluginId = () => page().state.detail?.pluginId;
  const catalogId = () => page().state.catalogDetail?.id ?? "";
  const catalogInstallable = createMemo(() => {
    const result = page().state.catalogDetail?.result;
    return Boolean(result && installRequestForDiscoveryDetail(result));
  });
  const settingsParentRoute = () =>
    new URLSearchParams(page().routeData?.location.search ?? "").get("from") === "plugins"
      ? ("plugins" as const)
      : ("plugin-settings" as const);
  const catalogSkillsSection = () => {
    const staticCatalog = page().state.catalogDetail?.result;
    const version = staticCatalog?.plugin.catalog.latestVersion;
    if (!staticCatalog || !version || !staticCatalog.detail.skills.length) {
      return undefined;
    }
    const onOpen = (skill: { name: string; description?: string }) =>
      onOpenSkill(
        { source: "catalog", catalogId: staticCatalog.plugin.id, version, skillName: skill.name },
        {
          description: skill.description,
          publisher: staticCatalog.detail.author?.handle ?? staticCatalog.plugin.catalog.author,
        },
      );
    return renderPluginSkillsSection(staticCatalog.detail.skills, onOpen);
  };
  const shared = createMemo(() => ({
    registerRemovalHeading: page().registerRemovalHeading,
    registerInstallAction: page().registerInstallAction,
    registerIcon: page().icons.register,
    connected: page().gateway.connected,
    loading: page().loading,
    result: page().state.result,
    presentedEnabled: props.page.presentedEnabled,
    error: page().state.error,
    busy: page().state.busy,
    messages: page().state.messages,
    iconUrls: page().state.iconUrls,
    iconLoading: page().icons.installed.isLoading,
    canMutate: page().canMutate(),
    mutationBlockedReason: page().accessBlockedReason(page().state.result?.mutationAllowed),
    configBusy: configState().configLoading,
    configError: configState().lastError,
    configRead: currentConfigRead(configState()),
    configSchemaRead: page().context.runtimeConfig.schemaRead,
    canEditConfig: page().canEditConfig(),
    configValue: configState().configForm,
    configHints: configState().configUiHints,
    configSchemaLoading: configState().configSchemaLoading,
    rawConfigSchema: configState().configSchema,
    settingsContext: page().context,
    onIconError: (pluginId: string) => page().icons.installed.handleError(pluginId),
    onSetEnabled: (pluginId: string, enabled: boolean, rowKey: string) =>
      void page().consent.mutateInstalledPlugin(pluginId, enabled ? "enable" : "disable", rowKey),
    onUninstall: (pluginId: string, rowKey: string) => void page().uninstall(pluginId, rowKey),
    onConfigPatch: (path: Array<string | number>, value: unknown) =>
      page().settings.patch(path, value),
    onConfigRemove: (path: Array<string | number>) => page().settings.patch(path, undefined),
    onConfigReload: page().reloadConfig,
    onConfigReadRetry: actions.retryConfigRead,
    onConfigWriteRetry: () => void page().context.runtimeConfig.retry(),
    onRefresh: () => void page().refreshCatalog(),
    onAskPlugin: onAskPlugin(),
    onSelectPrompt: (prompt: string) => void page().recommendedPrompts.select(prompt),
    promptBlockedReason: page().recommendedPrompts.blockedReason(),
    onAskSetting: ask(),
  }));

  function CatalogInventory() {
    const origin = installedOrigin;
    installedOrigin = undefined;
    const catalogRead = createMemo(() => props.page.catalogRead());
    const loading = () => {
      latest(catalogRead);
      return page().routeLoading() || isPending(catalogRead);
    };
    return (
      <Inventory
        loading={loading()}
        returnPluginId={
          origin?.epoch === page().gateway.epoch && !page().routeData?.location.hash
            ? origin.id
            : undefined
        }
      />
    );
  }

  function Inventory(inventoryProps: { loading: boolean; returnPluginId?: string }) {
    return (
      <PluginSettingsInventory
        {...shared()}
        loading={inventoryProps.loading}
        returnPluginId={inventoryProps.returnPluginId}
        tab={page().settingsTab()}
        query={query()}
        onTabChange={actions.selectSettingsTab}
        onQueryChange={setQuery}
        exploreHref={pathForRoute("plugins", page().context.basePath)}
        onOpenCatalog={() => actions.openPluginCatalog()}
        pluginHref={(pluginId) => pathForPluginSettings(pluginId, page().context.basePath)}
        onOpenPlugin={(id) => {
          installedOrigin = { id, epoch: page().gateway.epoch };
          actions.openPluginSettings(id);
        }}
      />
    );
  }

  function InstalledDetail(detailProps: { pluginId: string }) {
    const inspection = () => page().state.detail?.inspection;
    const components = () => inspection()?.components;
    const skills = createMemo(
      () => components()?.skillDetails ?? components()?.skills.map((name) => ({ name })) ?? [],
    );
    const settings = () => page().state.installedDetailTab === "configuration";
    const manageToolBlocks = () =>
      page().surface === "settings" &&
      !settings() &&
      page().context.runtimeConfig.canPatch === true &&
      page().accessBlockedReason() === null &&
      Boolean(page().state.detail?.inspection) &&
      Boolean(
        (page().state.detail?.tools ?? page().state.detail?.inspection?.declared.tools)?.length,
      );
    const settingsLocation = () =>
      page().surface === "discovery"
        ? pluginSettingsLocation(detailProps.pluginId)
        : pluginDetailLocation(page().routeData?.location, true);
    const overviewLocation = () => pluginDetailLocation(page().routeData?.location, false);
    return (
      <PluginDetailBoundary onRetry={() => void page().showDetails(detailProps.pluginId)}>
        <Show when={manageToolBlocks()}>
          <LoadPluginToolBlocks load={() => void page().context.runtimeConfig.ensureLoaded()} />
        </Show>
        <PluginSettingsDetail
          {...shared()}
          promptBusy={page().recommendedPrompts.pending}
          pluginId={detailProps.pluginId}
          installProgress={page().consent.getActiveInstall(pluginRowKey(detailProps.pluginId))}
          inspection={inspection() ?? null}
          onConnectProvider={
            inspection()?.plugin.id === detailProps.pluginId &&
            inspection()?.providerSignIn &&
            canCallGatewayMethod(page().gateway.snapshot, "models.authLogin", "operator.admin")
              ? () =>
                  page().context.navigate("model-providers", {
                    search: `?${new URLSearchParams({
                      connect: "1",
                      plugin: detailProps.pluginId,
                    }).toString()}`,
                  })
              : undefined
          }
          mcpLoginBusy={page().mcpLogin.busy}
          canMcpLogin={canCallGatewayMethod(
            page().gateway.snapshot,
            "mcp.authLogin",
            "operator.admin",
          )}
          onMcpLogin={(serverName) => void page().mcpLogin.start(serverName)}
          canMcpLogout={canCallGatewayMethod(
            page().gateway.snapshot,
            "mcp.authLogout",
            "operator.admin",
          )}
          onMcpLogout={(serverName) => void page().mcpLogin.signOut(serverName)}
          catalog={page().state.detail?.catalog}
          inspectionRead={page().inspectionRead}
          catalogLoading={page().state.detail?.catalogLoading}
          catalogIconUrls={page().state.catalogIconUrls}
          catalogIconLoading={page().icons.catalog.isLoading}
          resolveCredential={page().settings.resolveCredential}
          toolBlocks={
            manageToolBlocks()
              ? {
                  entries: pluginToolBlockEntries(
                    resolveEditableSnapshotConfig(configState().configSnapshot),
                  ),
                  saving: configState().configAutoSaveStatus === "saving",
                  set: (name, blocked) => {
                    void page().context.runtimeConfig.patchFromSnapshot((snapshot) => {
                      const entries = pluginToolBlockEntries(snapshot);
                      if (!entries) {
                        return { error: t("pluginsPage.toolBlockUnavailable") };
                      }
                      const remaining = entries.filter(
                        (entry) => normalizeToolPolicyName(entry) !== name,
                      );
                      return {
                        options: {
                          raw: { tools: { deny: blocked ? [...remaining, name] : remaining } },
                          note: `tools: ${blocked ? "block" : "unblock"} ${name}`,
                          replacePaths: blocked ? undefined : ["tools.deny"],
                          canDispatch: manageToolBlocks,
                        },
                      };
                    });
                  },
                }
              : undefined
          }
          tools={page().state.detail?.tools}
          onOpenTool={(tool) => page().skillPreview.openTool(tool)}
          onOpenMcpServer={(server) => page().skillPreview.openMcpServer(server)}
          skillsSection={
            skills().length
              ? renderPluginSkillsSection(skills(), (skill) =>
                  onOpenSkill(
                    { source: "installed", pluginId: detailProps.pluginId, skillName: skill.name },
                    {
                      description: skill.description,
                      publisher: page().state.detail?.catalog?.detail.author?.handle,
                    },
                  ),
                )
              : !components()
                ? catalogSkillsSection()
                : undefined
          }
          settingsHref={`${settingsLocation().pathname ?? ""}${settingsLocation().search}`}
          backHref={
            settings()
              ? `${overviewLocation().pathname ?? ""}${overviewLocation().search}`
              : page().surface === "discovery"
                ? discoveryListHref()
                : pathForRoute(settingsParentRoute(), page().context.basePath)
          }
          backLabel={t("tabs.plugins")}
          tab={page().state.installedDetailTab}
          onBack={() => {
            if (settings()) {
              actions.selectInstalledDetailTab("readme");
            } else if (page().surface === "discovery") {
              page().closeCatalogDetail();
            } else {
              actions.closeSettingsDetail(settingsParentRoute());
            }
          }}
          onRetryInspection={() => void page().showDetails(detailProps.pluginId)}
          onTabChange={actions.selectInstalledDetailTab}
        />
      </PluginDetailBoundary>
    );
  }

  return (
    <>
      {page().surface === "discovery" && !page().state.catalogDetail && (
        <PluginsHubHeader
          active="plugins"
          onSelect={(tab: PluginsHubTab) => {
            if (tab !== "plugins" || page().surface !== "discovery") {
              page().context.navigate(tab);
            }
          }}
          filter={() => (
            <PluginCatalogFilterMenu
              selection={discovery()}
              onUpdate={(update) => page().selectDiscovery(update)}
            />
          )}
          secondaryAction={{
            label: t("pluginsPage.pluginSettings"),
            icon: <Icon name="settings" />,
            onClick: () => actions.openPluginSettings(null),
          }}
        />
      )}
      {page().surface !== "discovery" && !detailPluginId() && (
        <SettingsPageHeader
          registerHeading={page().registerRemovalHeading}
          title={t("tabs.plugins")}
          subtitle={t("pluginsPage.settingsDescription")}
        />
      )}
      <SettingsWorkspace>
        {PluginRowMessageView(page().state.pageNotice ?? undefined)}
        {page().surface === "discovery" ? (
          <div ref={(element) => (catalogPanel = element)} {...pluginsHubPanel("plugins")}>
            <Show when={page().state.catalogDetail && page().loading && !hasInventory()}>
              <div class={page().state.catalogDetail?.result ? "muted" : "sr-only"} role="status">
                {t("pluginsPage.loading")}
              </div>
            </Show>
            <Show when={page().state.error}>
              {(error) => (
                <PluginRetryError error={error()} onRetry={() => void page().refreshCatalog()} />
              )}
            </Show>
            {page().state.catalogDetail ? (
              detailPluginId() && !page().consent.getActiveInstall(`install:${catalogId()}`) ? (
                <InstalledDetail pluginId={detailPluginId()!} />
              ) : (
                <PluginDetailBoundary
                  onRetry={() =>
                    void page().showCatalogDetail(page().state.catalogDetail?.id ?? null)
                  }
                >
                  <PluginCatalogDetail
                    registerRemovalHeading={page().registerRemovalHeading}
                    registerInstallAction={page().registerInstallAction}
                    registerIcon={page().icons.register}
                    onAskPlugin={onAskPlugin()}
                    onSelectPrompt={(prompt) => void page().recommendedPrompts.select(prompt)}
                    promptBusy={page().recommendedPrompts.pending}
                    promptBlockedReason={page().recommendedPrompts.blockedReason()}
                    connected={page().gateway.connected}
                    skillsSection={catalogSkillsSection()}
                    onOpenMcpServer={(server) => page().skillPreview.openMcpServer(server)}
                    preview={page().state.catalogDetail?.preview}
                    result={page().state.catalogDetail?.result ?? null}
                    error={page().state.catalogDetail?.error}
                    backHref={discoveryListHref()}
                    onBack={() => page().closeCatalogDetail()}
                    onRetry={() =>
                      void page().showCatalogDetail(page().state.catalogDetail?.id ?? null)
                    }
                    installTitle={
                      installPaused() ? t("pluginsPage.installPausedByUpdate") : undefined
                    }
                    canInstall={
                      page().canMutate() &&
                      !installPaused() &&
                      !page().state.messages[`install:${catalogId()}`]?.savedInstall &&
                      catalogInstallable()
                    }
                    installBlockedReason={page().accessBlockedReason(
                      page().state.result?.mutationAllowed,
                    )}
                    onInstall={(detail) => void page().installCatalogEntry(catalogId(), detail)}
                    busy={Boolean(page().state.busy[`install:${catalogId()}`])}
                    installProgress={page()
                      .consent.read()
                      .installProgress.get(`install:${catalogId()}`)}
                    message={page().state.messages[`install:${catalogId()}`]}
                    onContinueInstall={(request) =>
                      void page().consent.install(request, `install:${catalogId()}`)
                    }
                    iconUrls={page().state.catalogIconUrls}
                    iconLoading={page().icons.catalog.isLoading}
                  />
                </PluginDetailBoundary>
              )
            ) : (
              <SettingsPage wide carapace>
                <RestoreCatalogScroll />
                <PluginCatalogResults
                  registerInstallAction={page().registerInstallAction}
                  {...discovery()}
                  registerIcon={page().icons.register}
                  connected={page().gateway.connected}
                  onRetryCategories={() => void page().discovery.ensureCategories(true)}
                  iconUrls={page().state.catalogIconUrls}
                  pluginIconUrls={page().state.iconUrls}
                  iconLoading={page().icons.catalog.isLoading}
                  pluginIconLoading={page().icons.installed.isLoading}
                  installTitle={
                    installPaused() ? t("pluginsPage.installPausedByUpdate") : undefined
                  }
                  canInstall={page().canMutate() && !installPaused()}
                  installProgress={page().consent.read().installProgress}
                  inventory={page().state.result?.plugins}
                  entryHref={(id) => pathForPluginCatalogEntry(id, page().context.basePath)}
                  onIntentChange={(intent) =>
                    page().selectDiscovery((current) =>
                      selectPluginDiscoveryShelf(current, { intent, category: null }),
                    )
                  }
                  onCategoryChange={(category) =>
                    page().selectDiscovery((current) =>
                      selectPluginDiscoveryShelf(current, { intent: "all", category }),
                    )
                  }
                  onClearFilters={() => page().selectDiscovery(clearPluginDiscoveryFilters)}
                  onQueryChange={(nextQuery) => page().updateDiscoveryQuery(nextQuery)}
                  onOpenEntry={(id) => {
                    const top = catalogPanel.closest<HTMLElement>(".content")?.scrollTop;
                    returnPosition = top ? { top, selection: catalogSelection() } : undefined;
                    page().context.navigate("plugins", {
                      pathname: pathForPluginCatalogEntry(id, page().context.basePath),
                    });
                  }}
                  client={page().gateway.client}
                  onInstall={(id, detail) => void page().installCatalogEntry(id, detail)}
                  onRetryInstall={(id) => void page().consent.retryInstall(`install:${id}`)}
                  onSignIn={
                    canCallGatewayMethod(page().gateway.snapshot, "mcp.authLogin", "operator.admin")
                      ? (pluginId, serverName) => void page().mcpLogin.start(serverName, pluginId)
                      : undefined
                  }
                  signInBusy={page().mcpLogin.busy}
                  busy={page().state.busy}
                  messages={page().state.messages}
                  onContinueInstall={(id, request) =>
                    void page().consent.install(request, `install:${id}`)
                  }
                  onLoadMore={() => void page().discovery.loadMore()}
                  onRetry={() => void page().discovery.refresh()}
                />
              </SettingsPage>
            )}
          </div>
        ) : detailPluginId() ? (
          <InstalledDetail pluginId={detailPluginId()!} />
        ) : (
          <Errored
            fallback={(error, reset) => (
              <PluginRetryError
                error={formatUiError(error())}
                onRetry={() => {
                  void page().refreshCatalog();
                  reset();
                }}
              />
            )}
          >
            <Show when={hasInventory()} fallback={<Inventory loading={page().loading} />}>
              <Loading fallback={<Inventory loading={true} />}>
                <CatalogInventory />
              </Loading>
            </Show>
          </Errored>
        )}
      </SettingsWorkspace>
      <PluginSkillPreview
        preview={props.page.skillPreview}
        state={props.page.skillPreview.read()}
      />
      <Show when={props.page.mcpLogin.dialog.state().phase !== "idle"}>
        <ShellComponentBoundary
          label={t("modelSetup.wizard.dialogLabel")}
          onClose={() => props.page.mcpLogin.reset()}
          showLoading
        >
          <WizardLogin
            controller={props.page.mcpLogin.dialog}
            browserSignIn
            signInIcon={
              <Show when={page().mcpLogin.subject() ?? detailPluginId()}>
                {(pluginId) => (
                  <PluginArtTile
                    registerIcon={page().icons.register}
                    slug={pluginId()}
                    name={page().mcpLogin.dialog.state().authLabel ?? pluginId()}
                    iconUrl={page().state.iconUrls[pluginId()]}
                    loading={page().icons.installed.isLoading(pluginId())}
                    onIconError={() => page().icons.installed.handleError(pluginId())}
                  />
                )}
              </Show>
            }
          />
        </ShellComponentBoundary>
      </Show>
      <Show when={page().consent.read().consent}>
        {(consent) => {
          const icon = createMemo(() => {
            const pluginId = consent().pluginId;
            return {
              url: pluginId ? page().state.iconUrls[pluginId] : undefined,
              loading: Boolean(pluginId && page().icons.installed.isLoading(pluginId)),
            };
          });
          return (
            <PluginConsentDialog
              registerIcon={page().icons.register}
              consent={consent()}
              inspection={page().consent.read().inspection}
              inspectionRead={page().consent.read().inspectionRead}
              loading={page().consent.read().inspectionLoading}
              error={page().consent.read().inspectionError}
              iconUrl={icon().url}
              iconLoading={icon().loading}
              canMutate={page().canMutate()}
              mutationBlockedReason={page().accessBlockedReason(
                page().state.result?.mutationAllowed,
              )}
              busy={page().mutationSaving() || Object.values(page().state.busy).some(Boolean)}
              onCancel={() => page().consent.close()}
              onConfirm={() => page().consent.confirm()}
              onRetry={() => void page().consent.inspect()}
            />
          );
        }}
      </Show>
    </>
  );
}
