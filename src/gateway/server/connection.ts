import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolvePreauthHandshakeTimeoutMs } from "../../../packages/gateway-client/src/timeouts.js";
import { GATEWAY_SERVER_CAPS } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import { GATEWAY_STARTUP_PENDING_CLOSE_CAUSE } from "../../../packages/gateway-protocol/src/startup-unavailable.js";
import { getRuntimeConfig } from "../../config/io.js";
import { recordPairedNodeDisconnection } from "../../infra/device-pairing-node.js";
import { formatErrorMessage as formatError } from "../../infra/errors.js";
import { commitPresence, upsertPresence } from "../../infra/system-presence.js";
import { logRejectedLargePayload } from "../../logging/diagnostic-payload.js";
import { removeRemoteNodeInfo } from "../../skills/runtime/remote.js";
import { isWebchatClient } from "../../utils/message-channel.js";
import {
  acceptsSessionReplyParts,
  CONTROL_UI_HANDSHAKE_TIMEOUT_MS,
  SESSION_REPLY_PARTS,
  SESSION_REPLY_PART_BYTES,
  MAX_SESSION_REPLY_BYTES,
} from "../control-ui-bootstrap-contract.js";
import { getHeader } from "../http-header-value.js";
import {
  getRemoteControlUiIngressContext,
  hasCurrentRemoteControlUiIngress,
  type GatewayIngressAttribution,
} from "../ingress-attribution.js";
import { isLoopbackAddress } from "../net.js";
import { clearNodeWakeState } from "../node-wake-state.js";
import { deviceKindOf } from "../openclaw-id/device-kind.js";
import { recordOpenClawIdTunnelConnection } from "../openclaw-id/tunnel-connections.js";
import { recordOpenClawIdTunnelActivity } from "../openclaw-id/tunnel-principal.js";
import {
  indexPluginNodeCapabilitySurfaces,
  reconcileClientPluginNodeCapabilities,
  type PluginNodeCapabilitySurface,
} from "../plugin-node-capability.js";
import { serializeGatewayFrame, type SerializedGatewayFrame } from "../serialized-json.js";
import { MAX_BUFFERED_BYTES, WEBSOCKET_OPEN_READY_STATE } from "../server-constants.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { cleanupTalkConnection } from "../talk/session-registry.js";
import type { WebSocketHeartbeatDiagnostics } from "../websocket-keepalive.js";
import { formatForLog, logWs } from "../ws-log.js";
import { refreshClientPresence } from "./client-presence.js";
import { closeGatewayTransportWithGrace } from "./connection-transport-close.js";
import type {
  GatewayConnectionTransport,
  GatewayFrameWriteObserver,
  PrepareGatewayAuthenticatedReceive,
} from "./connection-transport.js";
import { sanitizeWsLogValue, stringMetaValue } from "./ws-connection-diagnostics.js";
import { HandshakeAuthLogLimiter } from "./ws-connection/handshake-auth-log-limiter.js";
import { attachGatewayWsMessageHandlerOnDemand } from "./ws-connection/message-handler-loader.js";
import type {
  GatewayWsMessageHandlerParams,
  WsOriginCheckMetrics,
} from "./ws-connection/message-handler-types.js";
import {
  GatewayNodeLifecycleDispatchTracker,
  NODE_LIFECYCLE_DISPATCH_DRAIN_TIMEOUT_MS,
} from "./ws-connection/node-lifecycle-dispatch.js";
import { resolveSharedGatewaySessionGeneration } from "./ws-shared-generation.js";
import { WS_HANDSHAKE_PHASES, type GatewayWsClient, type WsHandshakePhase } from "./ws-types.js";

const preconnectAuthLogLimiter = new HandshakeAuthLogLimiter();
export type GatewayConnectionOptions = Pick<
  GatewayWsMessageHandlerParams,
  | "bootId"
  | "clients"
  | "connectionWork"
  | "getResolvedAuth"
  | "gatewayExposure"
  | "getRequiredSharedGatewaySessionGeneration"
  | "rateLimiter"
  | "browserRateLimiter"
  | "nodeReapprovalCoordinator"
  | "isConnectPending"
  | "startupMethodsReady"
  | "isStartupPending"
  | "isPendingWorkerNodeSetup"
  | "admitsNodeSetupCompletion"
  | "gatewayMethods"
  | "events"
  | "refreshHealthSnapshot"
  | "logGateway"
  | "logHealth"
  | "logWsControl"
  | "extraHandlers"
  | "getMethodRegistry"
  | "buildRequestContext"
> & {
  getPluginNodeCapabilities?: () => PluginNodeCapabilitySurface[];
  preauthHandshakeTimeoutMs?: number;
  broadcast: GatewayRequestContext["broadcast"];
};

type GatewayConnectionLifecycle = Pick<
  GatewayWsMessageHandlerParams,
  | "connectionWork"
  | "connId"
  | "isStartupPending"
  | "send"
  | "close"
  | "isClosed"
  | "clearHandshakeTimer"
  | "getClient"
  | "setClient"
  | "setHandshakeState"
  | "advanceHandshakePhase"
  | "setCloseCause"
  | "setLastFrameMeta"
  | "logGateway"
  | "logWsControl"
>;

type AttachGatewayConnectionParams = GatewayConnectionOptions & {
  socket: GatewayConnectionTransport;
  connectionKind: NonNullable<GatewayWsClient["connectionKind"]>;
  request: IncomingMessage;
  ingressAttribution: GatewayIngressAttribution | undefined;
  releasePreauth: () => void;
  addresses: Pick<
    GatewayWsMessageHandlerParams,
    "remoteAddr" | "remotePort" | "localAddr" | "localPort" | "endpoint"
  >;
  pluginNodeCapabilities: PluginNodeCapabilitySurface[];
  pluginSurfaceBaseUrl?: string;
  originCheckMetrics: WsOriginCheckMetrics;
  prepareAuthenticatedReceive: PrepareGatewayAuthenticatedReceive;
  attachTransport?: (lifecycle: GatewayConnectionLifecycle) => (() => void) | void;
  onAuthenticated?: (
    client: GatewayWsClient,
    onHeartbeatTimeout: (diagnostics: WebSocketHeartbeatDiagnostics) => void,
  ) => () => void;
};

export function attachGatewayConnection(params: AttachGatewayConnectionParams) {
  const remoteIngress = getRemoteControlUiIngressContext(params.request);
  const {
    socket,
    connectionKind,
    request: upgradeReq,
    ingressAttribution,
    clients,
    connectionWork,
    getPluginNodeCapabilities,
    getResolvedAuth,
    getRequiredSharedGatewaySessionGeneration = () =>
      resolveSharedGatewaySessionGeneration(
        getResolvedAuth(),
        getRuntimeConfig().gateway?.trustedProxies,
      ),
    isStartupPending,
    logGateway,
    logWsControl,
    buildRequestContext,
  } = params;
  if (connectionWork.isClosing || !hasCurrentRemoteControlUiIngress(remoteIngress)) {
    socket.terminate();
    return;
  }
  let client: GatewayWsClient | null = null,
    closed = false;
  const [openedAt, connId] = [Date.now(), randomUUID()];
  const connectionController = new AbortController();
  const { remoteAddr, remotePort, localAddr, localPort, endpoint } = params.addresses;
  const requestHost = getHeader(upgradeReq, "host");
  const requestOrigin = getHeader(upgradeReq, "origin");
  const requestUserAgent = getHeader(upgradeReq, "user-agent");
  const forwardedFor = getHeader(upgradeReq, "x-forwarded-for");
  const openedDuringStartup = isStartupPending?.() === true;

  logWs("in", "open", { connId, remoteAddr, remotePort, localAddr, localPort, endpoint });
  let handshakeState: "pending" | "connected" | "failed" = "pending";
  let lastHandshakePhase: WsHandshakePhase = "tcp_accepted";
  let holdsPreauthBudget = true;
  let closeCause: string | undefined;
  let heartbeatDiagnostics: WebSocketHeartbeatDiagnostics | undefined;
  let closeMeta: Record<string, unknown> = {};
  let lastFrameType: string | undefined;
  let lastFrameMethod: string | undefined;
  let lastFrameId: string | undefined;
  let hasReceivedPreauthFrame = false;
  const nodeLifecycleDispatch = new GatewayNodeLifecycleDispatchTracker();

  socket.once("message", () => {
    hasReceivedPreauthFrame = true;
  });

  const advanceHandshakePhase = (next: WsHandshakePhase) => {
    if (WS_HANDSHAKE_PHASES.indexOf(next) > WS_HANDSHAKE_PHASES.indexOf(lastHandshakePhase)) {
      lastHandshakePhase = next;
    }
  };

  const setCloseCause = (cause: string, meta?: Record<string, unknown>) => {
    if (!closeCause) {
      closeCause = cause;
    }
    if (meta && Object.keys(meta).length > 0) {
      closeMeta = { ...closeMeta, ...meta };
    }
  };

  const releasePreauthBudget = () => {
    if (!holdsPreauthBudget) {
      return;
    }
    holdsPreauthBudget = false;
    params.releasePreauth();
  };

  const setLastFrameMeta = (meta: { type?: string; method?: string; id?: string }) => {
    if (meta.type || meta.method || meta.id) {
      lastFrameType = meta.type ?? lastFrameType;
      lastFrameMethod = meta.method ?? lastFrameMethod;
      lastFrameId = meta.id ?? lastFrameId;
    }
  };

  let stopKeepalive: (() => void) | undefined;
  let cleanupTransport: (() => void) | void;
  let retainClientUntilNodeDrain = false;
  const handshakeTimeoutMs = resolvePreauthHandshakeTimeoutMs({
    configuredTimeoutMs:
      params.preauthHandshakeTimeoutMs ??
      (connectionKind === "gateway" && requestOrigin?.trim()
        ? CONTROL_UI_HANDSHAKE_TIMEOUT_MS
        : undefined),
  });
  const handshakeTimer = setTimeout(() => {
    if (!client) {
      handshakeState = "failed";
      setCloseCause("handshake-timeout", {
        handshakeMs: Date.now() - openedAt,
        endpoint,
        phase: lastHandshakePhase,
      });
      logWsControl.warn(
        `handshake timeout conn=${connId} peer=${endpoint ?? "n/a"} remote=${remoteAddr ?? "?"} phase=${lastHandshakePhase}`,
      );
      if (connectionKind === "worker") {
        close(1008, "invalid-handshake");
      } else {
        close();
      }
    }
  }, handshakeTimeoutMs);

  const retireTransport = () => {
    if (closed) {
      return;
    }
    closed = true;
    connectionController.abort();
    clearTimeout(handshakeTimer);
    stopKeepalive?.();
    cleanupTransport?.();
    cleanupTransport = undefined;
    releasePreauthBudget();
  };

  const retireConnection = () => {
    retainClientUntilNodeDrain ||=
      !closed && client?.connect.role === "node" && nodeLifecycleDispatch.hasActive();
    retireTransport();
    if (client && !retainClientUntilNodeDrain) {
      clients.delete(client);
    }
  };
  const closeWithGrace = (code = 1000, reason?: string) => {
    if (closed) {
      return;
    }
    retireConnection();
    closeGatewayTransportWithGrace(socket, code, reason ?? "");
  };
  const close = closeWithGrace;
  const closeRemoteIngress = () => closeWithGrace(1008, "remote web app ingress closed");
  remoteIngress?.signal.addEventListener("abort", closeRemoteIngress, { once: true });
  socket.once("close", () =>
    remoteIngress?.signal.removeEventListener("abort", closeRemoteIngress),
  );

  const releaseConnection = connectionWork.registerConnection(() => {
    closeWithGrace(1012, connectionKind === "worker" ? "gateway-shutdown" : "service restart");
  });

  const transportWritable = () => {
    if (closed) {
      return false;
    }
    if (socket.readyState !== WEBSOCKET_OPEN_READY_STATE) {
      close();
      return false;
    }
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      logRejectedLargePayload({
        surface: "gateway.ws.outbound_buffer",
        bytes: socket.bufferedAmount,
        limitBytes: MAX_BUFFERED_BYTES,
        reason: "ws_send_buffer_close",
      });
      setCloseCause("outbound-buffer-exceeded", {
        bytes: socket.bufferedAmount,
        limitBytes: MAX_BUFFERED_BYTES,
      });
      closeWithGrace(1008, connectionKind === "worker" ? "slow-consumer" : "slow consumer");
      return false;
    }
    return true;
  };

  const send = (obj: unknown, observeWrite?: GatewayFrameWriteObserver, method?: string) => {
    if (!hasCurrentRemoteControlUiIngress(remoteIngress)) {
      closeRemoteIngress();
      return { kind: "unavailable" } as const;
    }
    if (!transportWritable()) {
      return { kind: "unavailable" } as const;
    }
    let encoded: Buffer | SerializedGatewayFrame;
    try {
      const serialized = serializeGatewayFrame(obj);
      encoded = typeof serialized === "string" ? Buffer.from(serialized) : serialized;
    } catch (error) {
      return { kind: "serialization", error } as const;
    }
    let onWritten: ReturnType<GatewayFrameWriteObserver> | undefined;
    try {
      const bytes = encoded.byteLength;
      const frame = asOptionalRecord(obj);
      if (
        method === "sessions.messages.subscribe" &&
        !observeWrite &&
        bytes > SESSION_REPLY_PART_BYTES &&
        bytes <= MAX_SESSION_REPLY_BYTES &&
        frame?.type === "res" &&
        frame.ok === true &&
        typeof frame.id === "string" &&
        frame.id.length <= 128 &&
        connectionKind === "gateway" &&
        client &&
        acceptsSessionReplyParts(client.connect)
      ) {
        const data = Buffer.isBuffer(encoded) ? encoded : encoded.toBuffer();
        let written = 0;
        for (let start = 0; start < bytes;) {
          let end = Math.min(start + SESSION_REPLY_PART_BYTES, bytes);
          while (end < bytes && (data[end]! & 0xc0) === 0x80) {
            end--;
          }
          if (!transportWritable()) {
            return { kind: "unavailable" } as const;
          }
          const text = data.toString("utf8", start, end);
          const part = Buffer.from(
            JSON.stringify([SESSION_REPLY_PARTS, frame.id, start, bytes, text]),
          );
          socket.send(part, { binary: false });
          written += part.length;
          start = end;
        }
        return { kind: "sent", bytes: written } as const;
      }
      onWritten = observeWrite?.(bytes);
      const wireBytes = socket.send(encoded, { binary: false }, onWritten);
      if (frame?.type === "event" && typeof frame.event === "string") {
        socket.recordEventSent?.(frame.event, encoded, undefined, undefined, wireBytes);
      }
      return { kind: "sent", bytes } as const;
    } catch (error) {
      onWritten?.(error instanceof Error ? error : new Error("WebSocket send failed"));
      socket.terminate();
      retireConnection();
      return { kind: "unavailable" } as const;
    }
  };

  const connectNonce = randomUUID();
  if (connectionKind === "gateway") {
    send({
      type: "event",
      event: "connect.challenge",
      payload: {
        nonce: connectNonce,
        ts: Date.now(),
        capabilities: [
          GATEWAY_SERVER_CAPS.COMPUTER_RUN_STEPS,
          GATEWAY_SERVER_CAPS.MODEL_CATALOG_SNAPSHOT,
          GATEWAY_SERVER_CAPS.CHAT_CURSOR_SUBSCRIBE_PIPELINE,
          GATEWAY_SERVER_CAPS.MODEL_CATALOG_REVISION,
        ],
      },
    });
  }
  advanceHandshakePhase("ws_upgrade_started");

  const isNoisySwiftPmHelperClose = (userAgent: string | undefined, remote: string | undefined) =>
    normalizeLowercaseStringOrEmpty(userAgent).includes("swiftpm-testing-helper") &&
    isLoopbackAddress(remote);

  const isExpectedLocalAppStartupAbort = (code: number) =>
    openedDuringStartup &&
    (code === 1001 || code === 1006) &&
    lastHandshakePhase === "ws_upgrade_started" &&
    !hasReceivedPreauthFrame &&
    lastFrameType === undefined &&
    normalizeLowercaseStringOrEmpty(requestUserAgent).startsWith("openclaw/") &&
    isLoopbackAddress(remoteAddr);

  const handleSocketClose = async (code: number, reason: Buffer) => {
    const durationMs = Date.now() - openedAt;
    const disconnectContext = { cause: closeCause, durationMs, ...heartbeatDiagnostics };
    const logForwardedFor = sanitizeWsLogValue(forwardedFor);
    const logOrigin = sanitizeWsLogValue(requestOrigin);
    const logHost = sanitizeWsLogValue(requestHost);
    const logUserAgent = sanitizeWsLogValue(requestUserAgent);
    const rawReason = reason?.toString() ?? "";
    const logReason = sanitizeWsLogValue(rawReason);
    const handshakeIncomplete = lastHandshakePhase !== "ready";
    const closeContext = {
      ...disconnectContext,
      handshake: handshakeState,
      ...(handshakeIncomplete ? { phase: lastHandshakePhase } : {}),
      lastFrameType,
      lastFrameMethod,
      lastFrameId,
      host: logHost,
      origin: logOrigin,
      userAgent: logUserAgent,
      forwardedFor: logForwardedFor,
      remoteAddr,
      remotePort,
      localAddr,
      localPort,
      endpoint,
      ...closeMeta,
    };
    if (!client) {
      const logFn =
        isNoisySwiftPmHelperClose(requestUserAgent, remoteAddr) ||
        closeCause === GATEWAY_STARTUP_PENDING_CLOSE_CAUSE ||
        isExpectedLocalAppStartupAbort(code)
          ? logWsControl.debug
          : logWsControl.warn;
      const suppressedText =
        closeCause === "unauthorized"
          ? preconnectAuthLogLimiter.missingCredentialLogSuffix({
              reason: stringMetaValue(closeMeta, "authReason"),
              remoteAddr,
              client:
                stringMetaValue(closeMeta, "clientDisplayName") ??
                stringMetaValue(closeMeta, "client"),
              mode: stringMetaValue(closeMeta, "mode"),
              authProvided: "none",
            })
          : preconnectAuthLogLimiter.nativeAuthUnavailableLogSuffix({
              code,
              reason: rawReason,
              remoteAddr:
                ingressAttribution && ingressAttribution.kind !== "unattributable-proxy"
                  ? ingressAttribution.clientIp
                  : remoteAddr,
              origin: requestOrigin,
              userAgent: requestUserAgent,
            });
      if (suppressedText !== undefined) {
        logFn(
          `closed before connect conn=${connId} peer=${endpoint ?? "n/a"} remote=${remoteAddr ?? "?"} fwd=${logForwardedFor || "n/a"} origin=${logOrigin || "n/a"} host=${logHost || "n/a"} ua=${logUserAgent || "n/a"} code=${code ?? "n/a"} reason=${logReason || "n/a"} phase=${lastHandshakePhase}${suppressedText}`,
          closeContext,
        );
      }
    }
    if (client && isWebchatClient(client.connect.client)) {
      logWsControl.info(
        `webchat disconnected code=${code} reason=${logReason || "n/a"} conn=${connId}`,
        disconnectContext,
      );
    }
    if (client?.authenticatedUserId) {
      logWsControl.info(
        `authenticated user disconnected code=${code} reason=${logReason || "n/a"} conn=${connId} user=${formatForLog(client.authenticatedUserId)}`,
        disconnectContext,
      );
    }
    if (connectionKind === "gateway") {
      const context = buildRequestContext();
      cleanupTalkConnection(connId, logGateway);
      context.unsubscribeAllSessionEvents(connId);
      context.terminalSessions?.handleDisconnect(connId);
      let currentDisconnectedNodeId: string | null = null;
      let disconnectedNodeHistory: Parameters<typeof recordPairedNodeDisconnection>[0] | undefined;
      if (client?.connect?.role === "node") {
        const nodeId = client.connect.device?.id ?? client.connect.client.id;
        retainClientUntilNodeDrain = true;
        retireTransport();
        try {
          if (nodeLifecycleDispatch.hasActive()) {
            const drained = await nodeLifecycleDispatch.drain();
            if (!drained) {
              logGateway.warn(
                `node lifecycle dispatch drain timed out after ${NODE_LIFECYCLE_DISPATCH_DRAIN_TIMEOUT_MS}ms conn=${connId}`,
              );
            }
          }
          const nodeSession = context.nodeRegistry.get(nodeId);
          if (nodeSession?.connId === connId && nodeSession.pairingGeneration) {
            disconnectedNodeHistory = {
              nodeId: nodeSession.nodeId,
              connectedAtMs: nodeSession.connectedAtMs,
              disconnectedAtMs: Date.now(),
              ...(nodeSession.hostStats ? { hostStats: nodeSession.hostStats } : {}),
              expectedPairingGeneration: {
                nodeId: nodeSession.nodeId,
                key: nodeSession.pairingGeneration,
              },
            };
          }
          currentDisconnectedNodeId = context.nodeRegistry.unregister(connId);
        } finally {
          retainClientUntilNodeDrain = false;
        }
      }
      if (
        client?.presenceKey &&
        (client.connect.role !== "node" || currentDisconnectedNodeId !== null)
      ) {
        upsertPresence(client.presenceKey, {
          reason: "disconnect",
          watchedSessions: undefined,
        });
        commitPresence(client.presenceKey, connId);
        buildRequestContext().publishPresence();
      }
      if (currentDisconnectedNodeId) {
        removeRemoteNodeInfo(currentDisconnectedNodeId);
        context.nodeUnsubscribeAll(currentDisconnectedNodeId);
        clearNodeWakeState(currentDisconnectedNodeId);
      }
      if (disconnectedNodeHistory && currentDisconnectedNodeId === disconnectedNodeHistory.nodeId) {
        try {
          await recordPairedNodeDisconnection(disconnectedNodeHistory);
        } catch (error) {
          logGateway.warn(
            `failed to record node disconnect for ${disconnectedNodeHistory.nodeId}: ${formatForLog(error)}`,
          );
        }
      }
    }
    logWs("out", "close", {
      connId,
      code,
      reason: logReason,
      ...disconnectContext,
      handshake: handshakeState,
      ...(handshakeIncomplete ? { phase: lastHandshakePhase } : {}),
      lastFrameType,
      lastFrameMethod,
      lastFrameId,
      endpoint,
    });
    retireConnection();
  };
  socket.once("close", (code, reason) => {
    connectionController.abort();
    void connectionWork
      .trackCleanup(() => handleSocketClose(code, reason))
      .catch((error: unknown) => {
        logGateway.error(`websocket close cleanup failed conn=${connId}: ${formatError(error)}`);
        retireConnection();
      })
      .finally(releaseConnection);
  });

  const setClient = (next: GatewayWsClient) => {
    if (closed || client || !hasCurrentRemoteControlUiIngress(remoteIngress)) {
      return false;
    }
    if (
      next.connect.role === "node" &&
      !reconcileClientPluginNodeCapabilities(
        next,
        indexPluginNodeCapabilitySurfaces(getPluginNodeCapabilities?.() ?? []),
        () => close(1012, "node capabilities changed"),
      )
    ) {
      return false;
    }
    if (next.worker) {
      for (const existing of clients) {
        if (existing.worker?.environmentId === next.worker.environmentId) {
          existing.invalidated = true;
          clients.delete(existing);
          try {
            existing.socket.terminate();
          } catch {
            existing.socket.close(1008, "credential-replaced");
          }
        }
      }
    }
    releasePreauthBudget();
    next.connectionSignal = connectionController.signal;
    client = next;
    clients.add(next);
    if (next.internal?.openclawIdPeerKey) {
      recordOpenClawIdTunnelConnection(
        next.connId,
        next.internal.openclawIdPeerKey,
        connectionController.signal,
      );
    }
    if (next.internal?.openclawIdPrincipal) {
      const { platform, deviceFamily } = next.connect.client;
      recordOpenClawIdTunnelActivity(
        next.internal.openclawIdPrincipal,
        deviceKindOf({ platform, deviceFamily, userAgent: requestUserAgent }),
      );
    }
    if (
      next.presenceKey &&
      (next.authenticatedUserId || next.authenticatedUserProfile) &&
      next.connect.role !== "node"
    ) {
      next.personPresence = { onlineSince: Date.now() };
      refreshClientPresence(clients, next);
    }
    stopKeepalive = params.onAuthenticated?.(next, (diagnostics) => {
      heartbeatDiagnostics = diagnostics;
      setCloseCause("heartbeat-timeout");
      try {
        socket.terminate();
      } catch {
        close();
      }
    });
    return true;
  };

  const connectionLifecycle = {
    connectionWork,
    connId,
    isStartupPending,
    send,
    close,
    isClosed: () => closed || !hasCurrentRemoteControlUiIngress(remoteIngress),
    clearHandshakeTimer: () => clearTimeout(handshakeTimer),
    getClient: () => client,
    setClient,
    setHandshakeState: (next: "pending" | "connected" | "failed") => {
      handshakeState = next;
    },
    advanceHandshakePhase,
    setCloseCause,
    setLastFrameMeta,
    logGateway,
    logWsControl,
  };
  cleanupTransport = params.attachTransport?.(connectionLifecycle);
  if (connectionKind === "worker") {
    return;
  }

  if (!ingressAttribution || ingressAttribution.kind === "unattributable-proxy") {
    setCloseCause("missing-ingress-attribution");
    logWsControl.warn(`gateway websocket missing prepared ingress attribution conn=${connId}`);
    close(1008, "gateway ingress attribution required");
    return;
  }

  attachGatewayWsMessageHandlerOnDemand({
    ...params,
    ...connectionLifecycle,
    upgradeReq,
    ingressAttribution,
    ...params.addresses,
    forwardedFor,
    requestHost,
    requestOrigin,
    requestUserAgent,
    connectNonce,
    getRequiredSharedGatewaySessionGeneration,
    nodeLifecycleDispatch,
  });
}
