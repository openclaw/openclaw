import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { RawData } from "ws";
import {
  createWebSocketStream,
  WebSocketServer as NpmWebSocketServer,
} from "../../../packages/gateway-client/src/websocket.js";
import { rawDataByteLength, rawDataToString } from "../../infra/ws.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  NODE_DESKTOP_ATTACH_PATH,
  NODE_PORTAL_ATTACH_PATH,
  NODE_STREAM_MAX_FRAME_BYTES,
} from "../../shared/node-desktop-stream.js";
import { createOneTimeTicketStore } from "../../shared/one-time-ticket-store.js";
import { rejectWebSocketUpgrade } from "../../shared/websocket-upgrade-reject.js";
import { isWorkerDesktopArdPassword } from "../../shared/worker-desktop-descriptor.js";
import { hasExactOwnKeys } from "../../worker/protocol-record.js";
import type { NodeRegistry } from "../node-registry.js";
import { startWebSocketKeepalive } from "../websocket-keepalive.js";

type WebSocket = import("ws").WebSocket;

const DEFAULT_TICKET_TTL_MS = 60_000;
const streamLog = createSubsystemLogger("gateway/node-stream");

type NodeDesktopStreamMetadata =
  | { auth: "paired-native" }
  | {
      auth: "vnc-password" | "ard-account";
      /** Managed RFB password for VncAuth or ARD; never returned to a browser. */
      vncPassword?: string;
    };

type AttachedNodeDesktopStream = NodeDesktopStreamMetadata & { stream: Duplex };
type AttachedNodePortalStream = { stream: Duplex };
type NodeStreamKind = "desktop" | "portal";

type NodeDesktopStreamBinding = {
  nodeId: string;
  connId: string;
  pairingGeneration: string;
};

type TicketEntry = {
  kind: NodeStreamKind;
  binding: NodeDesktopStreamBinding;
  expiresAtMs: number;
  resolve: (stream: Duplex, metadata: NodeDesktopStreamMetadata | undefined) => void;
  reject: (error: Error) => void;
  redeemed: boolean;
  socket?: Duplex;
  ws?: WebSocket;
  stopKeepalive?: () => void;
  closeTrigger?: "attach-rejected" | "websocket-error";
};

type TicketNodeRegistry = Pick<
  NodeRegistry,
  "getForPairingGeneration" | "isConnectionCurrentPairingState"
>;

function parseStreamMetadata(
  data: RawData,
  isBinary: boolean,
  kind: NodeStreamKind,
): NodeDesktopStreamMetadata | undefined {
  const length = rawDataByteLength(data);
  if (!isBinary || length === 0 || length > NODE_STREAM_MAX_FRAME_BYTES) {
    throw new Error(`invalid node ${kind} attach metadata`);
  }
  let value: unknown;
  try {
    value = JSON.parse(rawDataToString(data));
  } catch {
    throw new Error(`invalid node ${kind} attach metadata`);
  }
  if (kind === "portal") {
    if (!isRecord(value) || value.ok !== true || Object.keys(value).length !== 1) {
      throw new Error("invalid node portal attach metadata");
    }
    return undefined;
  }
  // This in-process exporter belongs to the paired node, not an external RFB
  // server. Its existing one-use ticket authenticates the entire byte stream.
  if (isRecord(value) && value.auth === "paired-native" && hasExactOwnKeys(value, ["auth"])) {
    return { auth: "paired-native" };
  }
  if (
    !isRecord(value) ||
    (value.auth !== "vnc-password" && value.auth !== "ard-account") ||
    !hasExactOwnKeys(value, ["auth"], ["vncPassword"]) ||
    (value.vncPassword !== undefined && typeof value.vncPassword !== "string") ||
    (value.auth === "ard-account" &&
      value.vncPassword !== undefined &&
      !isWorkerDesktopArdPassword(value.vncPassword))
  ) {
    throw new Error("invalid node desktop attach metadata");
  }
  const { vncPassword } = value;
  if (vncPassword) {
    registerSecretValueForRedaction(vncPassword);
  }
  return { auth: value.auth, ...(vncPassword ? { vncPassword } : {}) };
}

function readAttachedStream(
  ws: WebSocket,
  kind: NodeStreamKind,
  onStreamError: (error: Error) => void,
): Promise<{ metadata: NodeDesktopStreamMetadata | undefined; stream: Duplex }> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      ws.off("message", onMessage);
      ws.off("close", onClose);
    };
    const onMessage = (data: RawData, isBinary: boolean) => {
      cleanup();
      try {
        const metadata = parseStreamMetadata(data, isBinary, kind);
        // Install the stream listener before the pairing recheck yields so early
        // desktop banner or portal response bytes cannot disappear.
        const stream = createWebSocketStream(ws, { allowHalfOpen: false });
        // Retain a safety listener through the asynchronous registry handoff;
        // the consumer adds its own lifecycle handler after claiming the stream.
        stream.on("error", onStreamError);
        resolve({
          metadata,
          stream,
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`node ${kind} stream closed before attach`));
    };
    const onError = (error: Error) => {
      cleanup();
      onStreamError(error);
      reject(error);
    };
    ws.once("message", onMessage);
    ws.once("close", onClose);
    // Keep this listener for the WebSocket lifetime. Invalid metadata never
    // creates a Duplex, so it remains the terminal protocol-error guard.
    ws.on("error", onError);
  });
}

/** Owns one-time node stream tickets and pairs authenticated desktop or portal duplexes. */
export function createNodeDesktopStreamBroker() {
  // Redemption keeps the attachment pending through authorization and metadata;
  // its ticket timer must still reject or cancel that in-flight handoff.
  const pending = new Map<string, TicketEntry>();
  const tickets = createOneTimeTicketStore<TicketEntry>({
    ttlMs: DEFAULT_TICKET_TTL_MS,
    onExpire: (entry, ticket) =>
      rejectTicket(ticket, new Error(`node ${entry.kind} stream ticket expired`)),
  });
  const wss = new NpmWebSocketServer({ noServer: true, maxPayload: NODE_STREAM_MAX_FRAME_BYTES });

  const remove = (ticket: string): TicketEntry | undefined => {
    const entry = pending.get(ticket);
    if (!entry) {
      return undefined;
    }
    pending.delete(ticket);
    tickets.delete(ticket);
    return entry;
  };

  const rejectTicket = (ticket: string, error: Error): void => {
    const entry = remove(ticket);
    if (!entry) {
      return;
    }
    entry.reject(error);
    entry.stopKeepalive?.();
    entry.closeTrigger ??= "attach-rejected";
    entry.ws?.close(1008, `node ${entry.kind} attach rejected`);
    entry.socket?.destroy();
  };

  const resolveTicket = (
    ticket: string,
    stream: Duplex,
    metadata: NodeDesktopStreamMetadata | undefined,
  ): void => {
    const entry = remove(ticket);
    if (!entry) {
      stream.destroy();
      return;
    }
    entry.resolve(stream, metadata);
  };

  function mintStream<T>(
    binding: NodeDesktopStreamBinding,
    kind: NodeStreamKind,
    attach: (stream: Duplex, metadata: NodeDesktopStreamMetadata | undefined) => T,
  ) {
    const nowMs = Date.now();
    const attached = createDeferredCore<T>();
    void attached.promise.catch(() => undefined);
    const entry: TicketEntry = {
      kind,
      binding,
      expiresAtMs: nowMs + DEFAULT_TICKET_TTL_MS,
      resolve(stream, metadata) {
        try {
          attached.resolve(attach(stream, metadata));
        } catch (error) {
          stream.destroy();
          attached.reject(error instanceof Error ? error : new Error(String(error)));
        }
      },
      reject: attached.reject,
      redeemed: false,
    };
    const { token: ticket, expiresAtMs } = tickets.mint(entry, { nowMs });
    pending.set(ticket, entry);
    return {
      ticket,
      attachPath: `${kind === "desktop" ? NODE_DESKTOP_ATTACH_PATH : NODE_PORTAL_ATTACH_PATH}?ticket=${ticket}`,
      expiresAtMs,
      attached: attached.promise,
      cancel() {
        rejectTicket(ticket, new Error(`node ${kind} stream ticket cancelled`));
      },
    };
  }

  function mint(binding: NodeDesktopStreamBinding) {
    return mintStream<AttachedNodeDesktopStream>(binding, "desktop", (stream, metadata) => {
      if (!metadata) {
        throw new Error("invalid node desktop attach metadata");
      }
      return { ...metadata, stream };
    });
  }

  function mintPortal(binding: NodeDesktopStreamBinding) {
    return mintStream<AttachedNodePortalStream>(binding, "portal", (stream) => ({ stream }));
  }

  const bindingIsCurrent = async (
    registry: TicketNodeRegistry,
    binding: NodeDesktopStreamBinding,
  ): Promise<boolean> => {
    const hasCurrentConnection = () =>
      registry.getForPairingGeneration(binding.nodeId, binding.pairingGeneration)?.connId ===
      binding.connId;
    return (
      hasCurrentConnection() &&
      (await registry.isConnectionCurrentPairingState(binding.connId)) &&
      hasCurrentConnection()
    );
  };

  async function handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    registry: TicketNodeRegistry,
  ): Promise<boolean> {
    const resource = new URL(req.url ?? "/", "http://127.0.0.1");
    const kind =
      resource.pathname === NODE_DESKTOP_ATTACH_PATH
        ? "desktop"
        : resource.pathname === NODE_PORTAL_ATTACH_PATH
          ? "portal"
          : undefined;
    if (!kind) {
      return false;
    }
    const ticket = (resource.searchParams.get("ticket") ?? "").trim();
    const entry = pending.get(ticket);
    if (!entry || entry.kind !== kind || entry.redeemed || entry.expiresAtMs <= Date.now()) {
      rejectWebSocketUpgrade(socket, { status: 401 });
      if (entry && entry.kind === kind && !entry.redeemed) {
        rejectTicket(ticket, new Error(`node ${kind} stream ticket expired`));
      }
      return true;
    }
    entry.redeemed = true;
    entry.socket = socket;
    const onSocketError = (error: Error) => rejectTicket(ticket, error);
    const onSocketClose = () =>
      rejectTicket(ticket, new Error(`node ${kind} attach closed during authorization`));
    socket.once("error", onSocketError);
    socket.once("end", onSocketClose);
    socket.once("close", onSocketClose);
    let current: boolean;
    try {
      current = await bindingIsCurrent(registry, entry.binding);
    } catch {
      current = false;
    }
    if (pending.get(ticket) !== entry) {
      return true;
    }
    socket.off("error", onSocketError);
    socket.off("end", onSocketClose);
    socket.off("close", onSocketClose);
    if (!current) {
      rejectWebSocketUpgrade(socket, { status: 401 });
      rejectTicket(ticket, new Error(`node ${kind} stream ticket binding is stale`));
      return true;
    }
    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        entry.socket = undefined;
        entry.ws = ws;
        ws.once("close", (closeCode) => {
          streamLog.info("node stream closed", {
            streamKind: kind,
            nodeId: entry.binding.nodeId,
            connId: entry.binding.connId,
            trigger: entry.closeTrigger ?? "websocket-close",
            closeCode,
          });
        });
        ws.once("error", () => {
          entry.closeTrigger ??= "websocket-error";
        });
        entry.stopKeepalive = startWebSocketKeepalive(ws);
        const attached = readAttachedStream(ws, kind, (error) => rejectTicket(ticket, error));
        void (async () => {
          try {
            const resolved = await attached;
            if (!(await bindingIsCurrent(registry, entry.binding))) {
              throw new Error(`node ${kind} stream ticket binding is stale`);
            }
            resolveTicket(ticket, resolved.stream, resolved.metadata);
          } catch (error) {
            rejectTicket(ticket, error instanceof Error ? error : new Error(String(error)));
          }
        })();
      });
    } catch (error) {
      rejectTicket(ticket, error instanceof Error ? error : new Error(String(error)));
    }
    return true;
  }

  return { mint, mintPortal, handleUpgrade };
}

export type NodeDesktopStreamBroker = ReturnType<typeof createNodeDesktopStreamBroker>;
