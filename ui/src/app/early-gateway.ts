import { EarlyGateway } from "../api/gateway-boot.ts";
import { GatewayBrowserClient } from "../api/gateway.ts";
import { routeIdFromPath } from "../app-route-paths.ts";
import { sessionRefFromPath } from "../app-session-route-paths.ts";
import { CONTROL_UI_BUILD_INFO } from "../build-info.ts";
import { generateUUID } from "../lib/uuid.ts";
import {
  CHAT_HISTORY_COMPACT_LIMIT,
  CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS,
  CHAT_HISTORY_REQUEST_MAX_BYTES,
} from "../pages/chat/chat-history-request-params.ts";
import type { prepareApplicationStartup } from "./bootstrap-connection.ts";
import { createGatewayCredentials } from "./gateway-store.credentials.ts";

export type EarlyApplicationGateway =
  | {
      transport: EarlyGateway;
      credentials: ReturnType<typeof createGatewayCredentials>;
    }
  | {
      transport: NonNullable<ReturnType<typeof GatewayBrowserClient.preconnect>>;
      credentials?: never;
    };

export function startEarlyApplicationGateway(
  initial: ReturnType<typeof prepareApplicationStartup>,
): EarlyApplicationGateway | undefined {
  const { settings, startup, applicationLocation, basePath } = initial;
  const isNewSession = routeIdFromPath(applicationLocation.pathname, basePath) === "new-session";
  if (!initial.ownsWarmBoot || initial.hasPendingGateway || startup.nativeClient) {
    return undefined;
  }
  if (isNewSession) {
    const transport = GatewayBrowserClient.preconnect(settings.gatewayUrl);
    return transport && { transport };
  }
  const route = sessionRefFromPath(applicationLocation.pathname, basePath);
  if (route?.kind !== "literal") {
    return undefined;
  }
  const credentials = createGatewayCredentials(true);
  const connection = credentials.prepare(
    {
      gatewayUrl: settings.gatewayUrl,
      token: settings.token,
      password: startup.password ?? "",
      bootstrapToken: startup.pendingBootstrapToken ?? "",
      ...(startup.pendingBootstrapProfile
        ? { bootstrapProfile: startup.pendingBootstrapProfile }
        : {}),
    },
    false,
    null,
  );
  const history = {
    toolResultMaxChars: CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS,
    knownState: {},
    limit: CHAT_HISTORY_COMPACT_LIMIT,
    maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
  };
  const transport = new EarlyGateway(
    {
      ...connection,
      chatTimeouts: initial.chatTimeoutsFor(connection.url),
      clientName: "openclaw-control-ui",
      clientVersion: CONTROL_UI_BUILD_INFO.version ?? "dev",
      clientBuildId: CONTROL_UI_BUILD_INFO.buildId,
      mode: "webchat",
      instanceId: generateUUID(),
      modelCatalog: { agentId: route.agentId, sessionKey: route.sessionKey },
    },
    route.sessionKey,
    connection.offlineRecoveryAuth && route.sessionKey !== settings.sessionKey
      ? undefined
      : history,
    window.location.href,
  );
  return { transport, credentials };
}
