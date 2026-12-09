/** Loopback extension relay with connection-bound Browser Relay Authentication v3. */
import crypto from "node:crypto";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import { safeEqualSecret } from "openclaw/plugin-sdk/security-runtime";
import { isLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  rawDataToString,
  readRequestBodyWithLimit,
  resolveRequestClientIp,
  WEBHOOK_BODY_READ_DEFAULTS,
} from "openclaw/plugin-sdk/webhook-ingress";
import {
  rejectWebSocketUpgrade,
  WebSocketServer,
  type WebSocket,
} from "openclaw/plugin-sdk/websocket-runtime";
import { relayListenerAudience } from "../../../chrome-extension/modules/relay-listener.js";
import { parseStrictJsonObject } from "../../../chrome-extension/modules/strict-json.js";
import { EXTENSION_RELAY_MAX_PAYLOAD_BYTES } from "../constants.js";
import { firstHeader } from "../http-auth.js";
import { effectiveBrowserRelayAuthRelease } from "./auth-release.js";
import { randomRelayId } from "./auth-v3-crypto.js";
import {
  authenticateExtensionWebSocket,
  closeRelayAuthSocket,
  trackAuthenticatedRelaySocket,
} from "./auth-v3-websocket.js";
import {
  BROWSER_RELAY_AUTH_CHALLENGE_PATH,
  BROWSER_RELAY_AUTH_COMPLETE_PATH,
  BROWSER_RELAY_CHALLENGE_TTL_MS,
  BROWSER_RELAY_EXTENSION_SUBPROTOCOL,
  getBrowserRelayAuthV3Authority,
  invalidateBrowserRelayAuthV3Authority,
  parseExtensionRelayResource,
  parseRelayHttpChallengeRequest,
  parseRelayHttpCompleteRequest,
  type BrowserRelayAuthV3Authority,
} from "./auth-v3.js";
import { RELAY_OWNER_PATH, relayOwnerResource } from "./owner-protocol.js";
import { attachRelayOwner } from "./owner-server.js";
import { handlePreAuthWebSocketUpgrade } from "./preauth-websocket-guard.js";
import { readExtensionRelayToken } from "./relay-auth.js";
import { ExtensionRelayBridge } from "./relay-bridge.js";
import {
  isAllowedExtensionOrigin,
  requestExtensionProtocolToken,
  requestProtocols,
} from "./relay-request.js";

export { authenticateExtensionWebSocket } from "./auth-v3-websocket.js";

const log = createSubsystemLogger("browser").child("extension-relay");
const INTERNAL_CDP_USERNAME = "openclaw-internal";
const MAX_AUTH_BODY_BYTES = 8 * 1024;

export { EXTENSION_RELAY_MAX_PAYLOAD_BYTES };

type HttpAuthGrant =
  | { stage: "challenged" | "authenticated"; version: 2 | 3; flow: "cdp" | "json-list" }
  | { stage: "awaiting-upgrade" };
type HttpAuthState =
  | { stage: "busy" }
  | (HttpAuthGrant & { authority: BrowserRelayAuthV3Authority; timer: NodeJS.Timeout });

export type ExtensionRelayHandle = {
  ownership: "owned";
  port: number;
  token: string;
  allowLegacyAuth: boolean;
  readonly retired: boolean;
  /** Process-only Basic credential for OpenClaw's own CDP client. Never persisted or printed. */
  internalToken: string;
  bridge: ExtensionRelayBridge;
  close: () => Promise<void>;
};

function decodeBasic(req: IncomingMessage): { username: string; password: string } | null {
  const auth = firstHeader(req.headers.authorization);
  if (!auth.startsWith("Basic ")) {
    return null;
  }
  try {
    const decoded = Buffer.from(auth.slice("Basic ".length), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    return separator < 0
      ? { username: "", password: decoded }
      : { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
  } catch {
    return null;
  }
}

function isAuthorizedInternal(req: IncomingMessage, internalToken: string): boolean {
  const basic = decodeBasic(req);
  return (
    basic?.username === INTERNAL_CDP_USERNAME && safeEqualSecret(internalToken, basic.password)
  );
}

function isAuthorizedLegacy(
  req: IncomingMessage,
  token: string,
  allowLegacyAuth: boolean,
): boolean {
  if (!allowLegacyAuth) {
    return false;
  }
  const auth = firstHeader(req.headers.authorization);
  if (auth.startsWith("Bearer ") && safeEqualSecret(token, auth.slice("Bearer ".length).trim())) {
    return true;
  }
  const basic = decodeBasic(req);
  if (basic && safeEqualSecret(token, basic.password)) {
    return true;
  }
  const protocolToken = requestExtensionProtocolToken(req);
  return protocolToken.length > 0 && safeEqualSecret(token, protocolToken);
}

function hasLoopbackHostHeader(req: IncomingMessage): boolean {
  const host = firstHeader(req.headers.host);
  if (!host) {
    return true;
  }
  const url = URL.parse(`http://${host}`);
  return url !== null && isLoopbackHost(url.hostname);
}

function writeJson(
  res: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string> = {},
): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(body)),
    ...headers,
  });
  res.end(body);
}

function rejectHttp(res: ServerResponse, status: number, message: string): void {
  res.once("finish", () => res.socket?.destroy());
  writeJson(res, status, { error: message }, { Connection: "close" });
}

async function readAuthBody(req: IncomingMessage): Promise<string | null> {
  try {
    return await readRequestBodyWithLimit(req, {
      ...WEBHOOK_BODY_READ_DEFAULTS.preAuth,
      maxBytes: MAX_AUTH_BODY_BYTES,
      destroyOnLimit: false,
    });
  } catch {
    return null;
  }
}

function currentAuthority(): BrowserRelayAuthV3Authority | null {
  const liveToken = readExtensionRelayToken();
  if (!liveToken) {
    invalidateBrowserRelayAuthV3Authority();
    return null;
  }
  return getBrowserRelayAuthV3Authority(liveToken);
}

function bindSocket(
  ws: WebSocket,
  handlers: { onMessage: (raw: string) => void; onClose: () => void | Promise<void> },
  authority: BrowserRelayAuthV3Authority,
): void {
  ws.on("message", (data) => {
    if (ws.readyState !== 1) {
      return;
    }
    // Admit each new command under the connection's original authority. The
    // authority owner retires every old connection when the host key changes.
    let current = false;
    try {
      current = currentAuthority() === authority;
    } catch {
      // A temporarily empty or unreadable secret cannot admit a new command.
    }
    if (!current) {
      closeRelayAuthSocket(ws);
      return;
    }
    handlers.onMessage(rawDataToString(data));
  });
  ws.on("close", () => {
    void Promise.resolve(handlers.onClose()).catch((error: unknown) =>
      log.warn(`Client cleanup incomplete: ${String(error)}`),
    );
  });
  ws.on("error", (err) => log.warn(`relay socket error: ${String(err)}`));
}

/** Wire an authenticated extension socket to its admitted relay authority. */
export function attachExtensionWebSocket(
  bridge: ExtensionRelayBridge,
  ws: WebSocket,
  authority: BrowserRelayAuthV3Authority,
): void {
  const handlers = bridge.attachExtensionSocket(ws, () => {
    ws.close(4008, "extension hello timeout");
    ws.terminate();
  });
  bindSocket(ws, handlers, authority);
}

export async function startExtensionRelayServer(params: {
  port: number;
  profileName?: string;
  token: string;
  allowLegacyAuth?: boolean;
  onRetire?: () => void;
}): Promise<ExtensionRelayHandle> {
  const allowLegacyAuth = params.allowLegacyAuth ?? true;
  const internalToken = crypto.randomBytes(32).toString("base64url");
  const owner = randomRelayId();
  let retired = false;
  let closing: Promise<void> | undefined;
  if (readExtensionRelayToken() === params.token) {
    getBrowserRelayAuthV3Authority(params.token);
  }
  const bridge = new ExtensionRelayBridge();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: EXTENSION_RELAY_MAX_PAYLOAD_BYTES,
  });
  const httpStates = new WeakMap<Duplex, HttpAuthState>();
  const socketAuthorities = new Map<Duplex, BrowserRelayAuthV3Authority>();
  const ownerConnections = new Map<WebSocket, () => Promise<void>>();

  const clearSocketState = (socket: Duplex) => {
    const state = httpStates.get(socket);
    if (state && "timer" in state) {
      clearTimeout(state.timer);
    }
    httpStates.delete(socket);
    const authority = socketAuthorities.get(socket);
    socketAuthorities.delete(socket);
    authority?.releaseConnection(socket);
  };
  const beginAuthResponse = (socket: Duplex, res: ServerResponse) => {
    const previous = httpStates.get(socket);
    if (previous && "timer" in previous) {
      clearTimeout(previous.timer);
    }
    const pending: HttpAuthState = { stage: "busy" };
    httpStates.set(socket, pending);
    return (grant: HttpAuthGrant, authority: BrowserRelayAuthV3Authority, payload: unknown) => {
      res.once("finish", () => {
        if (!socket.destroyed && httpStates.get(socket) === pending) {
          const timer = setTimeout(() => socket.destroy(), BROWSER_RELAY_CHALLENGE_TTL_MS).unref();
          httpStates.set(socket, { ...grant, authority, timer });
        }
      });
      writeJson(res, 200, payload);
    };
  };
  const registerHttpSocket = (
    socket: Duplex,
    authority: BrowserRelayAuthV3Authority,
    source: string,
    authVersion: 2 | 3,
  ): boolean => {
    if (socketAuthorities.has(socket)) {
      return true;
    }
    if (!authority.registerPendingConnection(socket, () => socket.destroy(), source, authVersion)) {
      return false;
    }
    socketAuthorities.set(socket, authority);
    socket.once("close", () => clearSocketState(socket));
    return true;
  };

  const versionPayload = () => ({
    Browser: bridge.identity?.browserVersion ?? "Chrome/unknown",
    "Protocol-Version": "1.3",
    "User-Agent": bridge.identity?.userAgent ?? "unknown",
    webSocketDebuggerUrl: `ws://127.0.0.1:${resolvedPort()}/cdp`,
  });

  const server: Server = http.createServer((req, res) => {
    void (async () => {
      if (!hasLoopbackHostHeader(req)) {
        rejectHttp(res, 403, "Forbidden");
        return;
      }
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      const socket = req.socket;
      const source = resolveRequestClientIp(req) ?? "unknown";
      const existingState = httpStates.get(socket);
      const authority = currentAuthority();

      const authVersion = path.startsWith("/_openclaw/relay/auth/v2/") ? 2 : 3;
      const challengePath = BROWSER_RELAY_AUTH_CHALLENGE_PATH.replace("/v3/", `/v${authVersion}/`);
      const completePath = BROWSER_RELAY_AUTH_COMPLETE_PATH.replace("/v3/", `/v${authVersion}/`);
      if (authVersion === 2 && effectiveBrowserRelayAuthRelease().minimumAuthVersion === 3) {
        rejectHttp(
          res,
          426,
          "Update the browser relay client to use Browser Relay Authentication v3",
        );
        return;
      }

      if (path === challengePath) {
        if (
          req.url !== challengePath ||
          req.method !== "POST" ||
          existingState ||
          !authority ||
          !registerHttpSocket(socket, authority, source, authVersion)
        ) {
          rejectHttp(res, existingState ? 409 : 400, "Invalid relay auth sequence");
          return;
        }
        const respond = beginAuthResponse(socket, res);
        const raw = await readAuthBody(req);
        const request =
          raw === null
            ? null
            : parseRelayHttpChallengeRequest(parseStrictJsonObject(raw), authVersion);
        const audience = relayListenerAudience("relay", resolvedPort());
        if (
          !request ||
          request.keyId !== authority.keyId ||
          (authVersion === 3 && request.audience !== audience)
        ) {
          clearSocketState(socket);
          rejectHttp(res, 400, "Invalid relay auth challenge request");
          return;
        }
        const challenge = authority.issueChallenge(
          socket,
          {
            type: "auth.hello",
            v: authVersion,
            keyId: request.keyId,
            clientNonce: request.clientNonce,
          },
          {
            audience,
            role: request.role,
            transport: request.transport,
            method: request.method,
            resource: request.resource,
            flow: request.flow,
          },
        );
        if (!challenge) {
          clearSocketState(socket);
          rejectHttp(res, 401, "Relay auth challenge rejected");
          return;
        }
        respond(
          { stage: "challenged", version: authVersion, flow: request.flow },
          authority,
          challenge,
        );
        return;
      }

      if (path === completePath) {
        if (
          req.url !== completePath ||
          req.method !== "POST" ||
          existingState?.stage !== "challenged" ||
          existingState.version !== authVersion
        ) {
          rejectHttp(res, 409, "Invalid relay auth sequence");
          return;
        }
        const respond = beginAuthResponse(socket, res);
        const raw = await readAuthBody(req);
        const request =
          raw === null
            ? null
            : parseRelayHttpCompleteRequest(parseStrictJsonObject(raw), authVersion);
        const completed = request
          ? existingState.authority.completeChallenge(socket, {
              type: "auth.response",
              ...request,
            })
          : null;
        if (!completed) {
          clearSocketState(socket);
          rejectHttp(res, 401, "Relay auth proof failed");
          return;
        }
        respond(
          { stage: "authenticated", version: authVersion, flow: existingState.flow },
          existingState.authority,
          completed.ok,
        );
        return;
      }

      if (existingState?.stage === "authenticated") {
        const respond = beginAuthResponse(socket, res);
        if (existingState.flow === "cdp" && req.method === "GET" && req.url === "/json/version") {
          if (!bridge.extensionConnected) {
            clearSocketState(socket);
            rejectHttp(res, 503, "OpenClaw Chrome extension is not connected");
            return;
          }
          respond({ stage: "awaiting-upgrade" }, existingState.authority, versionPayload());
          return;
        }
        if (
          existingState.flow === "json-list" &&
          req.method === "GET" &&
          req.url === "/json/list"
        ) {
          clearSocketState(socket);
          res.once("finish", () => socket.destroy());
          writeJson(res, 200, bridge.devtoolsTargetDescriptors(), { Connection: "close" });
          return;
        }
        clearSocketState(socket);
        rejectHttp(res, 409, "Invalid relay auth sequence");
        return;
      }

      if (existingState) {
        clearSocketState(socket);
        rejectHttp(res, 409, "Invalid relay auth sequence");
        return;
      }

      const legacyOrInternal =
        isAuthorizedInternal(req, internalToken) ||
        (authority !== null &&
          isAuthorizedLegacy(req, readExtensionRelayToken() ?? "", allowLegacyAuth));
      if (!legacyOrInternal) {
        rejectHttp(res, 401, "Unauthorized");
        return;
      }
      if (req.method === "GET" && (path === "/json/version" || path === "/json/version/")) {
        if (!bridge.extensionConnected) {
          writeJson(res, 503, {
            error:
              "OpenClaw Chrome extension is not connected. Install the extension and pair it with `openclaw browser extension pair`.",
          });
          return;
        }
        writeJson(res, 200, versionPayload());
        return;
      }
      if (req.method === "GET" && (path === "/json" || path === "/json/list")) {
        writeJson(res, 200, bridge.devtoolsTargetDescriptors());
        return;
      }
      rejectHttp(res, 404, "Not found");
    })().catch((err: unknown) => {
      log.warn(`relay HTTP request failed: ${String(err)}`);
      if (!res.headersSent) {
        rejectHttp(res, 500, "Relay request failed");
      } else {
        res.destroy();
      }
    });
  });

  server.on("upgrade", (req, socket, head) => {
    // HTTP no longer owns socket errors after handing off an upgrade.
    socket.once("error", () => socket.destroy());
    const path = (req.url ?? "/").split("?")[0];
    const source = resolveRequestClientIp(req) ?? "unknown";
    if (retired) {
      rejectWebSocketUpgrade(socket, { status: 503 });
      return;
    }
    if (!hasLoopbackHostHeader(req)) {
      rejectWebSocketUpgrade(socket, { status: 403 });
      return;
    }
    if (path === RELAY_OWNER_PATH) {
      const resource = params.profileName
        ? relayOwnerResource(resolvedPort(), params.profileName)
        : null;
      const authority = currentAuthority();
      const protocols = requestProtocols(req);
      if (
        !resource ||
        req.url !== resource ||
        !authority ||
        readExtensionRelayToken() !== params.token ||
        retired ||
        protocols.length !== 1 ||
        protocols[0] !== BROWSER_RELAY_EXTENSION_SUBPROTOCOL
      ) {
        rejectWebSocketUpgrade(socket, { status: 403 });
        return;
      }
      handlePreAuthWebSocketUpgrade({
        wss,
        req,
        socket,
        head,
        onUpgrade: (ws, removePreAuthGuard) =>
          authenticateExtensionWebSocket({
            ws,
            authority,
            source,
            audience: relayListenerAudience("relay", resolvedPort()),
            resource: `${resource}&owner=${owner}`,
            binding: { role: "cdp", flow: "owner" },
            removePreAuthGuard,
            prepareAuthenticated: async () => () => {
              if (retired || readExtensionRelayToken() !== params.token) {
                throw new Error("Relay owner retired");
              }
              const closeOwner = attachRelayOwner({
                ws,
                bridge,
                allowLegacyAuth,
                retire: async () => {
                  await closeRelay();
                  params.onRetire?.();
                },
                isCurrent: () => !retired && readExtensionRelayToken() === params.token,
              });
              ownerConnections.set(ws, closeOwner);
              ws.once("close", () => {
                void closeOwner().then(
                  () => ownerConnections.delete(ws),
                  () => {},
                );
              });
            },
          }),
      });
      return;
    }
    if (path === "/extension") {
      if (!isAllowedExtensionOrigin(req)) {
        rejectWebSocketUpgrade(socket, { status: 403 });
        return;
      }
      const protocols = requestProtocols(req);
      const isV2 = protocols.length === 1 && protocols[0] === "openclaw-extension-relay.v2";
      if (
        protocols.includes("openclaw-extension-relay.v2") &&
        (!isV2 || effectiveBrowserRelayAuthRelease().minimumAuthVersion === 3)
      ) {
        rejectWebSocketUpgrade(socket, { status: 426 });
        return;
      }
      const resource = parseExtensionRelayResource(req.url ?? "/", "/extension");
      if (
        protocols.length === 1 &&
        (protocols[0] === BROWSER_RELAY_EXTENSION_SUBPROTOCOL || isV2) &&
        resource
      ) {
        const authority = currentAuthority();
        if (!authority) {
          rejectWebSocketUpgrade(socket, { status: 401 });
          return;
        }
        if (
          !handlePreAuthWebSocketUpgrade({
            wss,
            req,
            socket,
            head,
            onUpgrade: (ws, removePreAuthGuard) => {
              authenticateExtensionWebSocket({
                ws,
                authority,
                source,
                authVersion: isV2 ? 2 : 3,
                audience: relayListenerAudience("relay", resolvedPort()),
                resource,
                removePreAuthGuard,
                prepareAuthenticated: async () => () => {
                  attachExtensionWebSocket(bridge, ws, authority);
                  log.info("extension authenticated and connected to relay");
                },
              });
            },
          })
        ) {
          rejectWebSocketUpgrade(socket, { status: 400 });
        }
        return;
      }
      if (protocols.includes(BROWSER_RELAY_EXTENSION_SUBPROTOCOL)) {
        rejectWebSocketUpgrade(socket, { status: 400 });
        return;
      }
      const liveToken = readExtensionRelayToken();
      if (!liveToken || !isAuthorizedLegacy(req, liveToken, allowLegacyAuth)) {
        rejectWebSocketUpgrade(socket, { status: 401 });
        return;
      }
      const authority = getBrowserRelayAuthV3Authority(liveToken);
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (!trackAuthenticatedRelaySocket(authority, ws)) {
          return;
        }
        attachExtensionWebSocket(bridge, ws, authority);
        log.warn("legacy extension relay authentication accepted");
      });
      return;
    }
    if (path === "/cdp") {
      const state = httpStates.get(socket);
      if (req.url === "/cdp" && state?.stage === "awaiting-upgrade") {
        clearTimeout(state.timer);
        httpStates.delete(socket);
        wss.handleUpgrade(req, socket, head, (ws) =>
          bindSocket(ws, bridge.attachCdpClientSocket(ws), state.authority),
        );
        return;
      }
      if (
        !isAuthorizedInternal(req, internalToken) &&
        !isAuthorizedLegacy(req, readExtensionRelayToken() ?? "", allowLegacyAuth)
      ) {
        rejectWebSocketUpgrade(socket, { status: 401 });
        return;
      }
      const authority = currentAuthority();
      if (!authority) {
        rejectWebSocketUpgrade(socket, { status: 401 });
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) =>
        trackAuthenticatedRelaySocket(authority, ws)
          ? bindSocket(ws, bridge.attachCdpClientSocket(ws), authority)
          : undefined,
      );
      return;
    }
    rejectWebSocketUpgrade(socket, { status: 404 });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(params.port, "127.0.0.1", () => resolve());
  });
  server.unref();

  const resolvedPort = () => {
    const address = server.address();
    return typeof address === "object" && address ? address.port : params.port;
  };

  function closeRelay(): Promise<void> {
    return (closing ??= (async () => {
      retired = true;
      try {
        await Promise.all([...ownerConnections.values()].map((closeOwner) => closeOwner()));
      } finally {
        // This process owns physical retirement even when native cleanup fails.
        // Failed leases get no acknowledgement; the cleanup error still reaches the owner.
        for (const socket of socketAuthorities.keys()) {
          clearSocketState(socket);
          socket.destroy();
        }
        for (const client of wss.clients) {
          client.terminate();
        }
        bridge.dispose();
        wss.close();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    })());
  }

  return {
    ownership: "owned",
    port: resolvedPort(),
    token: params.token,
    allowLegacyAuth,
    get retired() {
      return retired;
    },
    internalToken,
    bridge,
    close: closeRelay,
  };
}
