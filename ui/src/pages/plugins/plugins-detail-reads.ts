import { createMemo, createSignal, type Accessor } from "solid-js";
import type { ToolsCatalogResult } from "../../api/types.ts";
import { pathForRoute } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import type { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import { inspectPlugin } from "../../lib/plugins/capability-consent-error.ts";
import { loadPluginDiscoveryDetail, type PluginDiscoveryEntry } from "../../lib/plugins/index.ts";
import { pluginRowKey } from "./plugin-row-message.tsx";
import {
  canRecoverInstalledClawHubRelease,
  installedClawHubFamily,
  inspectedClawHubRelease,
  matchingClawHubRelease,
  type createPluginsPageState,
  type PluginsPageCatalogDetail,
  type PluginsPageDetail,
} from "./plugins-page-model.ts";
import type { PluginsRouteData } from "./route-data.ts";
import type { PluginToolPreview } from "./tool-preview.tsx";

type ReadReceipt = { result: Promise<unknown> };
export type PluginDetailRead = { receipt: Accessor<ReadReceipt | null>; value: Accessor<null> };

function createReadReceipt() {
  const [receipt, setReceipt] = createSignal<ReadReceipt | null>(null, { ownedWrite: true });
  let retire = () => {};
  const reset = () => {
    retire();
    setReceipt(null);
  };
  return {
    receipt,
    reset,
    release: () => retire(),
    observe: (result: Promise<unknown>) => {
      reset();
      const lifetime = Promise.withResolvers<void>();
      retire = lifetime.resolve;
      const completion = Promise.race([result, lifetime.promise]);
      void completion.catch(() => {});
      setReceipt({ result: completion });
    },
  };
}

export function createPluginDetailReads(options: {
  state: ReturnType<typeof createPluginsPageState>;
  setState: (patch: Partial<ReturnType<typeof createPluginsPageState>>) => void;
  gateway: () => GatewayPageBinding;
  context: ApplicationContext;
  surface: () => "discovery" | "settings";
  routeData: () => PluginsRouteData | undefined;
  uninstalling: () => boolean;
  selectInstalled: (pluginId: string | null) => void;
  refreshInstalledIcon: (pluginId: string) => void;
  findCatalogEntry: (id: string) => PluginDiscoveryEntry | undefined;
}) {
  const inspectionReceipt = createReadReceipt();
  const inspection = {
    ...inspectionReceipt,
    value: createMemo(async () => {
      await inspectionReceipt.receipt()?.result;
      return null;
    }),
  };
  const catalog = createReadReceipt();
  const { state, setState } = options;
  async function showDetails(pluginId: string | null, loadInspection = true): Promise<void> {
    inspection.reset();
    options.selectInstalled(pluginId);
    const plugin = state.result?.plugins.find((entry) => entry.id === pluginId);
    const cachedCatalog = state.catalogDetail?.result;
    const gateway = options.gateway();
    const canInspect = !pluginId || state.busy[pluginRowKey(pluginId)] !== "uninstall";
    const current = state.detail;
    const previous =
      current?.pluginId === pluginId && (!current?.release || current.release.owner === plugin)
        ? current
        : null;
    const initial = pluginId
      ? {
          ...previous,
          pluginId,
          inspection: previous?.inspection ?? null,
          catalog:
            previous?.catalog ??
            (cachedCatalog && cachedCatalog.plugin.id === plugin?.catalogId
              ? cachedCatalog
              : undefined),
        }
      : null;
    setState({ detail: initial });
    const scope = gateway.capture();
    if (!loadInspection || !plugin?.installed || !initial || !scope || !canInspect) {
      return;
    }
    const { client } = scope;
    let ownedDetail: PluginsPageDetail = initial;
    const isCurrent = () =>
      gateway.isCurrent(scope) &&
      state.detail === ownedDetail &&
      state.result?.plugins.includes(plugin);
    const publish = (patch: Partial<PluginsPageDetail>) => {
      if (!isCurrent()) {
        return;
      }
      const verified = patch.release?.plugin.clawhubRelease;
      const prior =
        ownedDetail.release?.plugin.clawhubRelease ??
        matchingClawHubRelease(plugin, verified?.packageName);
      ownedDetail = { ...ownedDetail, ...patch };
      setState({ detail: ownedDetail });
      // Another client may have prepared the release before our first inspection.
      if (
        verified &&
        plugin.hasIcon &&
        (prior?.packageName !== verified.packageName || prior.version !== verified.version) &&
        isCurrent()
      ) {
        options.refreshInstalledIcon(plugin.id);
      }
    };
    const tools =
      isGatewayMethodAdvertised({ hello: gateway.snapshot?.hello }, "tools.catalog") === true
        ? client
            .request<ToolsCatalogResult>("tools.catalog", { includePlugins: true })
            .catch(() => undefined)
        : Promise.resolve(undefined);
    try {
      const read = inspectPlugin(client, plugin.id);
      inspection.observe(read);
      const inspected = await read;
      if (!isCurrent()) {
        return;
      }
      let release = inspectedClawHubRelease(plugin, inspected);
      const localCatalog = plugin.catalogId?.startsWith("local_");
      const catalogForInstall = (detail: PluginsPageDetail["catalog"]) =>
        !release ||
        release.plugin.version === plugin.version ||
        (detail &&
          detail.plugin.id === plugin.catalogId &&
          (localCatalog
            ? detail.detail.origin === "local" &&
              detail.plugin.local.installed &&
              detail.plugin.local.pluginId === plugin.id
            : detail.detail.origin === "clawhub" &&
              detail.detail.packageName === plugin.clawhubPackage &&
              detail.detail.selectedRelease?.version === release.plugin.version))
          ? detail
          : undefined;
      const initialCatalog = catalogForInstall(inspected.catalog ?? initial.catalog);
      publish({
        release,
        inspection: inspected,
        tools: undefined,
        catalog: initialCatalog,
        catalogLoading: Boolean(plugin.catalogId && !initialCatalog),
      });
      void tools.then((toolCatalog) => {
        if (!toolCatalog) {
          return;
        }
        const toolDetails = new Map<string, PluginToolPreview>(
          inspected.declared.tools.map((id) => [id, { id, label: id }]),
        );
        for (const group of toolCatalog.groups.filter((entry) => entry.pluginId === plugin.id)) {
          for (const tool of group.tools) {
            toolDetails.set(tool.id, {
              id: tool.id,
              label: tool.label,
              description: tool.fullDescription ?? tool.description,
              parameters: tool.parameters,
            });
          }
        }
        publish({ tools: [...toolDetails.values()] });
      });
      const catalogId = plugin.catalogId;
      if (!catalogId) {
        return;
      }
      const loadCatalog = (version?: string) =>
        loadPluginDiscoveryDetail(client, catalogId, undefined, version).catch(() => undefined);
      const requestedVersion = release?.plugin.version ?? plugin.version;
      let catalogDetail = await loadCatalog(requestedVersion);
      if (!isCurrent()) {
        return;
      }
      if (
        !matchingClawHubRelease(plugin, inspected.source?.packageName) &&
        !release?.plugin.clawhubRelease &&
        requestedVersion === plugin.version &&
        canRecoverInstalledClawHubRelease(plugin, inspected) &&
        installedClawHubFamily(plugin, catalogDetail, inspected) !== "code-plugin"
      ) {
        const prepared = await inspectPlugin(client, plugin.id).catch(() => undefined);
        if (!isCurrent()) {
          return;
        }
        const recovered = prepared && inspectedClawHubRelease(plugin, prepared);
        if (
          recovered &&
          prepared.source?.packageName === inspected.source?.packageName &&
          prepared.source?.integrity === inspected.source?.integrity
        ) {
          release = recovered;
          const recoveredCatalog = catalogForInstall(catalogDetail ?? initialCatalog);
          publish({ inspection: prepared, release, catalog: recoveredCatalog });
          if (!localCatalog && release.plugin.version !== requestedVersion && !recoveredCatalog) {
            catalogDetail = await loadCatalog(release.plugin.version);
          }
        }
      }
      publish({
        catalog: catalogForInstall(catalogDetail ?? initialCatalog),
        catalogLoading: false,
      });
    } catch {}
  }
  async function showCatalogDetail(id: string | null): Promise<void> {
    catalog.reset();
    if (options.surface() !== "discovery") {
      setState({ catalogDetail: null });
      return;
    }
    const gateway = options.gateway();
    const context = options.context;
    const location = options.routeData()?.location;
    const inventory = state.result;
    const uninstalling = options.uninstalling();
    const current = state.catalogDetail;
    if (uninstalling && current?.id === id) {
      return;
    }
    const previous = current?.id === id ? current : null;
    const previousResult = previous?.result;
    if (
      previousResult?.detail.origin === "local" &&
      previousResult.plugin.local.installed &&
      inventory &&
      !inventory.plugins.some((plugin) => plugin.id === previousResult.plugin.local.pluginId)
    ) {
      setState({ catalogDetail: null });
      void showDetails(null);
      context.replace("plugins", { pathname: pathForRoute("plugins", context.basePath) });
      return;
    }
    const scope = gateway.capture();
    const entry = id && scope && !previous?.preview ? options.findCatalogEntry(id) : undefined;
    const preview = previous?.preview ?? (entry && { id: entry.id, catalog: entry.catalog });
    const detail: PluginsPageCatalogDetail | null = id
      ? { id, preview, result: previousResult ?? null }
      : null;
    if (current?.id !== id) {
      void showDetails(null);
    }
    setState({ catalogDetail: detail });
    if (!detail || !scope) {
      return;
    }
    const installed = inventory?.plugins.find(
      (plugin) => plugin.installed && plugin.catalogId === id,
    );
    const clearInstallLink = () => {
      if (new URLSearchParams(location?.search).get("action") === "install") {
        context.replace("plugins", { pathname: location?.pathname, search: "" });
      }
    };
    if (installed) {
      clearInstallLink();
      await showDetails(installed.id);
      return;
    }
    void showDetails(null);
    const isCurrent = () => gateway.isCurrent(scope) && state.catalogDetail === detail;
    try {
      const read = loadPluginDiscoveryDetail(scope.client, detail.id);
      catalog.observe(read);
      const result = await read;
      if (isCurrent()) {
        const local = result.plugin.local;
        const currentInstalled = state.result?.plugins.find(
          (plugin) => plugin.installed && plugin.catalogId === detail.id,
        );
        if (local.installed && state.result && !currentInstalled) {
          setState({ catalogDetail: null });
          void showDetails(null);
          context.replace("plugins", { pathname: pathForRoute("plugins", context.basePath) });
          return;
        }
        setState({ catalogDetail: { ...detail, result } });
        void showDetails(local.installed ? (currentInstalled?.id ?? local.pluginId ?? null) : null);
        clearInstallLink();
      }
    } catch (error) {
      if (isCurrent()) {
        setState({ catalogDetail: { ...detail, error: formatUiError(error) } });
      }
    }
  }
  return { inspection, catalog, showDetails, showCatalogDetail };
}
