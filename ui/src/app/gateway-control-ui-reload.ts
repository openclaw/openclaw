import { CONTROL_UI_BOOTSTRAP_PROFILE_FRAGMENT_PARAM } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { reloadControlUiDocument } from "./stale-chunk-reload.ts";

export function createGatewayControlUiReloadOptions(
  gateway: {
    connection: { gatewayUrl: string; bootstrapToken: string; bootstrapProfile?: string };
    snapshot: { client: object | null };
  },
  canReload?: () => boolean,
) {
  const {
    connection,
    snapshot: { client },
  } = gateway;
  return {
    canReload: () =>
      canReload?.() !== false &&
      client !== null &&
      gateway.snapshot.client === client &&
      gateway.connection === connection &&
      (!connection.bootstrapToken || isSameOriginGateway(connection.gatewayUrl)),
    reload: () => {
      const url = new URL(window.location.href);
      if (connection.bootstrapToken) {
        url.searchParams.delete("gatewayUrl");
        const fragment = new URLSearchParams(url.hash.slice(1));
        fragment.set("gatewayUrl", connection.gatewayUrl);
        fragment.set("bootstrapToken", connection.bootstrapToken);
        if (connection.bootstrapProfile) {
          fragment.set(CONTROL_UI_BOOTSTRAP_PROFILE_FRAGMENT_PARAM, connection.bootstrapProfile);
        }
        url.hash = fragment.toString();
      }
      reloadControlUiDocument(url);
    },
  };
}

export function isSameOriginGateway(gatewayUrl: string): boolean {
  const url = URL.parse(gatewayUrl.replace(/^ws/u, "http"));
  return url !== null && url.origin === globalThis.location?.origin;
}

export const isDocumentGatewayScope = (scope: string, basePath: string): boolean =>
  scope === location.origin.replace(/^http/u, "ws") + basePath;
