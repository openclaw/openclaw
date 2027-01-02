import { gatewayCredentialScope, gatewayOriginScope } from "@openclaw/gateway-client/browser";
import { parseControlUiFocusLocation } from "@openclaw/session-url-contract";
import type { ControlUiBootstrapConfig } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { sameRouteLocation } from "../app-route-paths.ts";
import { gatewayWebSocketTransportUrl } from "../dev-gateway.ts";
import { resolveControlUiDocumentMode } from "./approval-deep-link.ts";
import { createBrowserHistory, readDocumentBootstrap, resolveControlUiPaths } from "./browser.ts";
import { readCredentialBootRecord } from "./gateway-store.credentials.ts";
import { hasEmbedderTransport, isRemoteControlUiIngress } from "./remote-ingress.ts";
import {
  loadGatewaySessionSelection,
  loadSettings,
  resolvePageGatewaySettings,
  saveSettings,
} from "./settings.ts";
import {
  normalizeLegacyTerminalViewLocation,
  resolveApplicationStartupSettings,
} from "./startup-settings.ts";

export function prepareApplicationStartup() {
  const history = createBrowserHistory();
  const startupLocation = history.location();
  const [basePath, resourceBasePath] = resolveControlUiPaths(
    startupLocation.pathname || globalThis.location?.pathname || "/",
  );
  const documentMode = resolveControlUiDocumentMode(startupLocation.pathname, basePath);
  const persistedSettings = loadSettings();
  const initialSettings = documentMode
    ? resolvePageGatewaySettings(persistedSettings)
    : persistedSettings;
  const startup = resolveApplicationStartupSettings(initialSettings, startupLocation);
  const startupTargetSelection =
    gatewayOriginScope(startup.settings.gatewayUrl) ===
    gatewayOriginScope(initialSettings.gatewayUrl)
      ? null
      : loadGatewaySessionSelection(startup.settings.gatewayUrl);
  const settings = startupTargetSelection
    ? {
        ...loadSettings(startup.settings.gatewayUrl),
        token: startup.settings.token,
        ...startupTargetSelection,
        selectedAgentId: startupTargetSelection.selectedAgentId,
      }
    : startup.settings;
  if (!sameRouteLocation(startup.location, startupLocation)) {
    history.replace(startup.location);
  }
  if (startup.changed && !documentMode) {
    saveSettings(settings);
  }
  const applicationLocation = normalizeLegacyTerminalViewLocation(startup.location, basePath);
  if (applicationLocation !== startup.location) {
    history.replace(applicationLocation);
  }
  const focusLocation = parseControlUiFocusLocation(applicationLocation, basePath);
  const startsApplicationRouter = documentMode === null && focusLocation === null;
  const ownsWarmBoot =
    startsApplicationRouter && !isRemoteControlUiIngress() && !hasEmbedderTransport();
  const hasPendingGateway = startup.pendingGatewayUrl !== null;
  const readStartupBootRecord = () =>
    ownsWarmBoot && !hasPendingGateway
      ? readCredentialBootRecord({
          gatewayUrl: settings.gatewayUrl,
          token: settings.token,
          bootstrapToken: startup.pendingBootstrapToken ?? "",
          password: startup.password ?? "",
        })
      : null;
  const documentGatewayScope = gatewayCredentialScope(
    `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${resourceBasePath}`,
  );
  const embedded = readDocumentBootstrap(resourceBasePath);
  return {
    get bootRecord() {
      return readStartupBootRecord();
    },
    history,
    basePath,
    resourceBasePath,
    documentGatewayScope,
    embedded,
    chatTimeoutsFor(
      url: string,
      config: Pick<ControlUiBootstrapConfig, "chatTimeouts"> | null = embedded,
    ) {
      return gatewayCredentialScope(gatewayWebSocketTransportUrl(url)) === documentGatewayScope
        ? config?.chatTimeouts
        : undefined;
    },
    documentMode,
    startup,
    settings,
    applicationLocation,
    startupLocationChanged: !sameRouteLocation(startupLocation, applicationLocation),
    focusLocation,
    startsApplicationRouter,
    ownsWarmBoot,
    hasPendingGateway,
  };
}
