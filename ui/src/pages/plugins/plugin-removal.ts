import { onSettled } from "solid-js";
import type { PluginsUninstallResult } from "../../../../packages/gateway-protocol/src/schema/plugins.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { pathForPluginCatalogEntry, pathForRoute } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import { pluginInstallOperations } from "./install-progress.ts";
import { confirmPluginRemoval } from "./plugin-removal-confirmation.ts";
import { replaceWithRemovedPlugin, type createPluginPageTargets } from "./plugin-removal-focus.ts";
import { pluginMutationWarnings, type createPluginsConsent } from "./plugins-consent.ts";
import type { createPluginDetailReads } from "./plugins-detail-reads.ts";
import type { createPluginsPageState } from "./plugins-page-model.ts";

type PageState = ReturnType<typeof createPluginsPageState>;

export function createPluginRemoval(options: {
  context: ApplicationContext;
  element: () => HTMLElement;
  state: PageState;
  setState: (patch: Partial<PageState>) => void;
  surface: () => "settings" | "discovery";
  activeRoutePluginId: () => string | null;
  gateway: GatewayPageBinding;
  consent: Pick<ReturnType<typeof createPluginsConsent>, "runMutation">;
  details: ReturnType<typeof createPluginDetailReads>;
  targets: Pick<ReturnType<typeof createPluginPageTargets>, "focusAfterRemoval">;
  refreshCatalog: (client: GatewayBrowserClient) => Promise<void>;
}) {
  const {
    context,
    state,
    setState,
    gateway,
    consent,
    details,
    targets,
    refreshCatalog,
    activeRoutePluginId,
  } = options;
  return async function uninstall(pluginId: string, rowKey: string): Promise<void> {
    const trigger = options.element().contains(document.activeElement)
      ? document.activeElement
      : null;
    const removed = state.result?.plugins.find((plugin) => plugin.id === pluginId);
    await consent.runMutation(
      rowKey,
      (client) => client.request<PluginsUninstallResult>("plugins.uninstall", { pluginId }),
      async (result, refreshError, client, isLatest) => {
        // Unlike row messages, a finished install receipt can outlive its admitting page.
        if (removed?.catalogId) {
          pluginInstallOperations(context.gateway).reconcilePluginInventory(
            "removed",
            removed.catalogId,
            pluginId,
          );
        }
        if (state.detail?.pluginId === pluginId) {
          setState({ detail: null });
        }
        // Removal hides its row; any remaining warning belongs to the page.
        if (isLatest()) {
          const notice = pluginMutationWarnings(result, refreshError);
          setState({ pageNotice: notice });
          if (options.surface() === "settings" && activeRoutePluginId() === pluginId) {
            if (removed?.clawhubPackage && removed.catalogId) {
              replaceWithRemovedPlugin(
                context,
                pathForPluginCatalogEntry(removed.catalogId, context.basePath),
                { trigger, notice },
              );
              // The destination route owns its fresh inventory and catalog reads.
              return;
            }
            context.replace("plugin-settings", {
              pathname: pathForRoute("plugin-settings", context.basePath),
            });
          }
        }
        await refreshCatalog(client);
        const detailRead = options.surface() === "discovery" && details.catalog.receipt();
        if (detailRead) {
          // The inventory refresh starts a separate catalog read. Its heading must exist first.
          await detailRead.result.catch(() => {});
        }
        if (isLatest() && (!detailRead || details.catalog.receipt() === detailRead)) {
          onSettled(() => targets.focusAfterRemoval(trigger));
        }
      },
      {
        action: "uninstall",
        confirm: () =>
          confirmPluginRemoval({
            pluginId,
            name: removed?.name ?? pluginId,
            context,
            gateway,
            inspection: details.inspection.receipt()?.result,
            detail: () => state.detail,
          }),
      },
    );
  };
}
