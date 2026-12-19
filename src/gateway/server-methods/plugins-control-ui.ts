import { isControlUiClient } from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validatePluginsControlUiListParams,
  validatePluginsControlUiReloadParams,
  validatePluginsControlUiReportParams,
  validatePluginsControlUiStatusParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  listControlUiPluginCatalog,
  listControlUiPluginActivations,
  reportControlUiPluginActivation,
  reloadControlUiPluginCatalog,
} from "../control-ui-plugin-assets.js";
import { listControlUiPluginDescriptors } from "../control-ui-plugin-tabs.js";
import { respondError } from "./response.js";
import type { GatewayClient, GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

function pluginAssetBasePath(client: GatewayClient | null) {
  const authority = client?.internal?.openclawIdPrincipal?.authority;
  return authority && "v" in authority ? "" : undefined;
}

export const pluginsControlUiHandlers: GatewayRequestHandlers = {
  "plugins.controlUi.report": defineValidatedGatewayHandler(
    "plugins.controlUi.report",
    validatePluginsControlUiReportParams,
    ({ params, client, respond, context }) => {
      const live =
        client?.connId &&
        context.getClientConnIds?.((candidate) => candidate === client).has(client.connId);
      if (!live || !isControlUiClient(client.connect.client)) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Activation reports require a connected Control UI",
        );
        return;
      }
      const rejectedPluginIds = params.reports
        .filter((report) => !reportControlUiPluginActivation(client, report))
        .map((report) => report.pluginId);
      if (rejectedPluginIds.length) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Activation report is for an inactive browser revision",
          { details: { rejectedPluginIds } },
        );
        return;
      }
      respond(true, { ok: true });
    },
  ),
  "plugins.controlUi.status": defineValidatedGatewayHandler(
    "plugins.controlUi.status",
    validatePluginsControlUiStatusParams,
    ({ params, respond, context }) => {
      const clients: Array<{
        connId: string;
        activations: ReturnType<typeof listControlUiPluginActivations>;
      }> = [];
      context.getClientConnIds?.((client) => {
        if (client.connId && isControlUiClient(client.connect.client)) {
          clients.push({
            connId: client.connId,
            activations: listControlUiPluginActivations(client, params.pluginId),
          });
        }
        return false;
      });
      if (clients.length > 128) {
        respondError(respond, ErrorCodes.UNAVAILABLE, "Too many connected Control UI clients");
        return;
      }
      respond(true, {
        clients: clients.toSorted((left, right) => left.connId.localeCompare(right.connId)),
      });
    },
  ),
  "plugins.controlUi.list": defineValidatedGatewayHandler(
    "plugins.controlUi.list",
    validatePluginsControlUiListParams,
    async ({ respond, client }) => {
      const catalog = await listControlUiPluginCatalog(pluginAssetBasePath(client));
      const inlineViews = listControlUiPluginDescriptors(client?.connect.scopes ?? []).flatMap(
        (descriptor) => {
          if (descriptor.surface !== "inline") {
            return [];
          }
          return [
            {
              pluginId: descriptor.pluginId,
              id: descriptor.id,
              label: descriptor.label,
              version: descriptor.version!,
            },
          ];
        },
      );
      respond(true, { ...catalog, ...(inlineViews.length ? { inlineViews } : {}) });
    },
    () => errorShape(ErrorCodes.UNAVAILABLE, "Control UI plugin catalog is unavailable"),
  ),
  "plugins.controlUi.reload": defineValidatedGatewayHandler(
    "plugins.controlUi.reload",
    validatePluginsControlUiReloadParams,
    async ({ params, respond, context, client }) => {
      const catalog = await reloadControlUiPluginCatalog(
        params.pluginId,
        pluginAssetBasePath(client),
      );
      context.broadcast("plugins.controlUi.changed", { revision: catalog.revision });
      respond(true, catalog);
    },
    () =>
      errorShape(
        ErrorCodes.UNAVAILABLE,
        "Control UI reload failed. Confirm the plugin is active, build its browser assets, and retry.",
      ),
  ),
};
