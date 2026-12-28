import { gatewayCredentialScope, gatewayOriginScope } from "@openclaw/gateway-client/browser";
import { parseControlUiFocusLocation } from "@openclaw/session-url-contract";
import type { RouteLocation } from "@openclaw/uirouter";
import type { ControlUiBootstrapConfig } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { sameRouteLocation } from "../app-route-paths.ts";
import { sessionRefFromPath } from "../app-session-route-paths.ts";
import { gatewayWebSocketTransportUrl } from "../dev-gateway.ts";
import { openControlUiDatabase } from "../lib/chat/control-ui-database.runtime.ts";
import {
  buildAgentMainSessionKey,
  isDashboardSessionKey,
  parseAgentSessionKey,
} from "../lib/sessions/session-key.ts";
import { prewarmChatSnapshot } from "../pages/chat/chat-snapshot-prewarm.ts";
import { resolveChatSnapshotKey } from "../pages/chat/session-snapshot-key.ts";
import { resolveControlUiDocumentMode } from "./approval-deep-link.ts";
import { finishBootFrame } from "./boot-composer.ts";
import type { BootRecord } from "./boot-record.ts";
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

function prewarmBootChat(
  record: BootRecord,
  lastSessionKey: string,
  location: RouteLocation,
  basePath: string,
): void {
  const target = sessionRefFromPath(location.pathname, basePath, record.agents.mainKey);
  const path = location.pathname.slice(basePath.length).replace(/\/$/u, "");
  if (!target && path !== "" && path !== "/chat") {
    return finishBootFrame();
  }
  const savedDashboardCandidate =
    target?.namespace === "dashboard" &&
    target.kind === "literal" &&
    target.slugCandidate &&
    isDashboardSessionKey(lastSessionKey) &&
    parseAgentSessionKey(lastSessionKey)?.agentId === target.agentId;
  const sessionKey = savedDashboardCandidate
    ? lastSessionKey
    : target?.kind === "main"
      ? buildAgentMainSessionKey({ agentId: target.agentId, mainKey: record.agents.mainKey })
      : target?.kind === "literal"
        ? target.sessionKey
        : lastSessionKey;
  const parsedSession = parseAgentSessionKey(sessionKey);
  if (!parsedSession || (target?.kind === "short" && parsedSession.agentId !== target.agentId)) {
    return finishBootFrame();
  }
  if (record.recoveryScope && document.documentElement.hasAttribute("data-openclaw-boot-chat")) {
    void openControlUiDatabase().catch(() => undefined);
  }
  void prewarmChatSnapshot(
    resolveChatSnapshotKey(
      {
        agentsList: record.agents,
        hello: null,
        assistantAgentId: null,
        settings: { gatewayUrl: record.scope },
        client: { offlineRecoveryScope: record.recoveryScope },
      },
      { sessionKey },
    ),
  );
}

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
  if (startup.changed && !documentMode && !startup.deferSettingsPersistence) {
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
  let snapshotReadStarted = false;
  return {
    get bootRecord() {
      return readStartupBootRecord();
    },
    prewarmChatSnapshot() {
      if (!snapshotReadStarted) {
        snapshotReadStarted = true;
        const bootRecord = readStartupBootRecord();
        if (!bootRecord) {
          return;
        }
        prewarmBootChat(bootRecord, settings.sessionKey, applicationLocation, basePath);
      }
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
    deferConnectionSettingsPersistence: startup.deferSettingsPersistence,
  };
}
