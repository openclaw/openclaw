/** Direct Gateway extension relay with in-band Browser Relay Authentication v3. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import { readRuntimeConfig as getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { safeEqualSecret } from "openclaw/plugin-sdk/security-runtime";
import { resolveRequestClientIp } from "openclaw/plugin-sdk/webhook-ingress";
import {
  rejectWebSocketUpgrade,
  WebSocketServer,
  type WebSocket,
} from "openclaw/plugin-sdk/websocket-runtime";
import { relayListenerAudience } from "../../../chrome-extension/modules/relay-listener.js";
import {
  getBrowserControlState,
  startBrowserControlServiceFromConfig,
} from "../../control-service.js";
import { describeBrowserControlUnavailable } from "../../plugin-enabled.js";
import { resolveFirstExtensionProfileName, resolveProfile } from "../config.js";
import { resolveBrowserRelayDescriptor } from "../extension-relay-descriptor.js";
import { getProfileLifecycle } from "../server-context.lifecycle.js";
import { browserRelayAcceptsV2 } from "./auth-release.js";
import { trackAuthenticatedRelaySocket } from "./auth-v3-websocket.js";
import {
  BROWSER_RELAY_EXTENSION_SUBPROTOCOL,
  getBrowserRelayAuthV3Authority,
  invalidateBrowserRelayAuthV3Authority,
  parseExtensionRelayResource,
  type BrowserRelayAuthV3Authority,
} from "./auth-v3.js";
import { handlePreAuthWebSocketUpgrade } from "./preauth-websocket-guard.js";
import { readExtensionRelayToken } from "./relay-auth.js";
import { ensureExtensionRelayForProfile } from "./relay-lifecycle.js";
import {
  isAllowedExtensionOrigin,
  LEGACY_EXTENSION_RELAY_PROTOCOL,
  requestExtensionProtocolToken,
  requestProtocols,
} from "./relay-request.js";
import {
  attachExtensionWebSocket,
  authenticateExtensionWebSocket,
  EXTENSION_RELAY_MAX_PAYLOAD_BYTES,
} from "./relay-server.js";

const log = createSubsystemLogger("browser").child("extension-relay-gateway");
const GATEWAY_EXTENSION_RELAY_PATH = "/browser/extension";

let wss: WebSocketServer | null = null;
function getWss(): WebSocketServer {
  wss ??= new WebSocketServer({ noServer: true, maxPayload: EXTENSION_RELAY_MAX_PAYLOAD_BYTES });
  return wss;
}

function requestedProfileName(resource: string, fallback: string): string {
  return new URL(resource, "http://127.0.0.1").searchParams.get("profile") ?? fallback;
}

async function resolveGatewayRelay(resource: string) {
  let state = getBrowserControlState();
  if (!state) {
    state = await startBrowserControlServiceFromConfig();
    if (!state) {
      throw new Error(await describeBrowserControlUnavailable());
    }
  }
  const profileName = requestedProfileName(
    resource,
    resolveFirstExtensionProfileName(state.resolved) ?? "chrome",
  );
  const resolved = resolveProfile(state.resolved, profileName);
  if (!resolved || resolved.driver !== "extension") {
    throw new Error(`Extension browser profile "${profileName}" was not found`);
  }
  const relay = await ensureExtensionRelayForProfile(state, resolved);
  const runtime = state.profiles.get(profileName);
  if (!runtime) {
    throw new Error("Gateway relay profile is unavailable");
  }
  const lifecycle = getProfileLifecycle(runtime);
  const profileSignal = lifecycle.controller.signal;
  return {
    relay,
    profileName,
    assertCurrent: () => {
      if (
        profileSignal.aborted ||
        lifecycle.transitionReason ||
        lifecycle.terminal ||
        getBrowserControlState() !== state ||
        state.extensionRelays?.get(profileName) !== relay ||
        state.profiles.get(profileName) !== runtime ||
        readExtensionRelayToken() !== relay.token ||
        resolveProfile(state.resolved, profileName)?.cdpPort !== relay.port
      ) {
        throw new Error("Gateway relay ingress was superseded");
      }
    },
  };
}

async function prepareGatewayIngress(
  access: Awaited<ReturnType<typeof resolveGatewayRelay>>,
  ws: WebSocket,
  authority: BrowserRelayAuthV3Authority,
  assertAuthenticated: () => void,
): Promise<() => void> {
  assertAuthenticated();
  access.assertCurrent();
  const relay = access.relay;
  const attach =
    relay.ownership === "borrowed"
      ? await relay.client.prepareIngress(ws)
      : () => attachExtensionWebSocket(relay.bridge, ws, authority);
  return () => {
    assertAuthenticated();
    access.assertCurrent();
    attach();
    log.info(`extension connected over gateway for profile "${access.profileName}"`);
  };
}

export async function handleGatewayExtensionMetadata(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const port = req.socket.localPort;
  const descriptor = port
    ? await resolveBrowserRelayDescriptor(
        getRuntimeConfig(),
        url.searchParams.get("profile") ?? undefined,
      )
    : null;
  res.writeHead(descriptor ? 200 : 503, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(
    JSON.stringify(
      descriptor
        ? {
            schemaVersion: 1,
            authVersion: 3,
            minimumAuthVersion: descriptor.metadata.minimumAuthVersion,
            keyId: descriptor.metadata.auth.keyId,
            listener: relayListenerAudience("gateway", port!),
          }
        : { error: "Browser relay unavailable" },
    ),
  );
}

/** Handle the plugin-owned Gateway upgrade path. */
export async function handleGatewayExtensionUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<boolean> {
  const resource = parseExtensionRelayResource(req.url ?? "/", GATEWAY_EXTENSION_RELAY_PATH);
  if (!resource) {
    return (req.url ?? "/").split("?")[0] === GATEWAY_EXTENSION_RELAY_PATH
      ? (rejectWebSocketUpgrade(socket, { status: 400 }), true)
      : false;
  }
  if (!isAllowedExtensionOrigin(req)) {
    rejectWebSocketUpgrade(socket, { status: 403 });
    return true;
  }

  const protocols = requestProtocols(req);
  const isV2 = protocols.length === 1 && protocols[0] === "openclaw-extension-relay.v2";
  if (protocols.includes("openclaw-extension-relay.v2") && (!isV2 || !browserRelayAcceptsV2)) {
    rejectWebSocketUpgrade(socket, { status: 426 });
    return true;
  }
  // Gateway records trusted-proxy attribution before plugin dispatch; direct harnesses
  // outside the Gateway fall back to the raw peer.
  const source = resolveRequestClientIp(req) ?? "unknown";
  const token = readExtensionRelayToken();
  if (!token) {
    invalidateBrowserRelayAuthV3Authority();
    rejectWebSocketUpgrade(socket, { status: 401 });
    return true;
  }
  const isV3 = protocols.length === 1 && protocols[0] === BROWSER_RELAY_EXTENSION_SUBPROTOCOL;
  const assertAuthenticated = () => {
    if (
      readExtensionRelayToken() !== token ||
      (!isV3 && !isV2 && getRuntimeConfig().browser?.extensionRelay?.allowLegacyAuth === false)
    ) {
      throw new Error("browser relay authentication changed");
    }
  };

  if (isV3 || isV2) {
    const port = req.socket.localPort;
    if (!port) {
      rejectWebSocketUpgrade(socket, { status: 503 });
      return true;
    }
    const authority = getBrowserRelayAuthV3Authority(token);
    if (
      !handlePreAuthWebSocketUpgrade({
        wss: getWss(),
        req,
        socket,
        head,
        onUpgrade: (ws, removePreAuthGuard) => {
          authenticateExtensionWebSocket({
            ws,
            authority,
            source,
            authVersion: isV2 ? 2 : 3,
            audience: relayListenerAudience("gateway", port),
            resource,
            removePreAuthGuard,
            prepareAuthenticated: async () => {
              // The proof may finish while an operator rotates the host key. Never
              // let an old authenticated socket lazy-start or claim a new bridge.
              assertAuthenticated();
              return await prepareGatewayIngress(
                await resolveGatewayRelay(resource),
                ws,
                authority,
                assertAuthenticated,
              );
            },
          });
        },
      })
    ) {
      rejectWebSocketUpgrade(socket, { status: 400 });
    }
    return true;
  }

  if (protocols.includes(BROWSER_RELAY_EXTENSION_SUBPROTOCOL)) {
    rejectWebSocketUpgrade(socket, { status: 400 });
    return true;
  }

  const config = getRuntimeConfig();
  const allowLegacyAuth = config.browser?.extensionRelay?.allowLegacyAuth !== false;
  const legacyToken = requestExtensionProtocolToken(req);
  if (
    !allowLegacyAuth ||
    !protocols.includes(LEGACY_EXTENSION_RELAY_PROTOCOL) ||
    legacyToken.length === 0 ||
    !safeEqualSecret(token, legacyToken)
  ) {
    rejectWebSocketUpgrade(socket, { status: 401 });
    return true;
  }

  let resolved;
  try {
    resolved = await resolveGatewayRelay(resource);
    assertAuthenticated();
  } catch (err) {
    log.warn(`failed to start Browser control for legacy extension relay: ${String(err)}`);
    rejectWebSocketUpgrade(socket, { status: 503 });
    return true;
  }
  const authority = getBrowserRelayAuthV3Authority(token);
  getWss().handleUpgrade(req, socket, head, (ws) => {
    // Pause before the first read tick, including upgrade-head bytes. Pausing
    // after receiver events begin cannot hold already-buffered application frames.
    ws.pause();
    // Borrowed ingress never passes through the local bridge's socket binding.
    ws.on("error", (err) => log.warn(`relay socket error: ${String(err)}`));
    if (!trackAuthenticatedRelaySocket(authority, ws)) {
      return;
    }
    void prepareGatewayIngress(resolved, ws, authority, assertAuthenticated)
      .then((attach) => {
        if (ws.readyState === 1) {
          attach();
        }
      })
      .catch(() => ws.close(1011, "Relay ingress unavailable"))
      // Failure must also drain the closing handshake instead of stranding a paused peer.
      .finally(() => ws.resume());
    log.warn(`legacy extension authentication accepted for profile "${resolved.profileName}"`);
  });
  return true;
}

export function disposeGatewayExtensionRelay(): void {
  if (!wss) {
    return;
  }
  for (const client of wss.clients) {
    client.terminate();
  }
  wss.close();
  wss = null;
}
