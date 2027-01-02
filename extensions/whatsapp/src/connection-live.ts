import type { GroupMetadata, WASocket, WAMessageKey, proto } from "baileys";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { ActiveWebListener, WebListenerCloseReason } from "./inbound/types.js";
import type { ReconnectPolicy } from "./reconnect.js";
import { waitForCredsSaveQueueWithTimeout } from "./session.js";
import { closeWhatsAppSocketAndWait } from "./socket-close.js";
import type { WhatsAppSocketTimingOptions } from "./socket-timing.js";

export const WHATSAPP_WATCHDOG_TIMEOUT_ERROR = "watchdog-timeout";

type TimerHandle = ReturnType<typeof setInterval>;

export type ManagedWhatsAppListener = ActiveWebListener & {
  onClose?: Promise<WebListenerCloseReason>;
  signalClose?: (reason?: WebListenerCloseReason) => void;
};

export type WhatsAppLiveConnection = {
  connectionId: string;
  startedAt: number;
  sock: WASocket;
  listener: ManagedWhatsAppListener;
  heartbeat: TimerHandle | null;
  watchdogTimer: TimerHandle | null;
  lastInboundAt: number | null;
  lastTransportActivityAt: number;
  handledMessages: number;
  unregisterUnhandled: (() => void) | null;
  unregisterTransportActivity: (() => void) | null;
  openedAfterRecentInbound: boolean;
  backgroundTasks: Set<Promise<unknown>>;
  closePromise: Promise<WebListenerCloseReason>;
  resolveClose: (reason: WebListenerCloseReason) => void;
  socketClosed: boolean;
};

export type WhatsAppSocketCleanup = Pick<WhatsAppLiveConnection, "sock" | "socketClosed">;

export type WhatsAppOpenConnectionParams = {
  connectionId: string;
  createListener: (context: {
    sock: WASocket;
    connection: WhatsAppLiveConnection;
  }) => Promise<ManagedWhatsAppListener>;
  onHeartbeat?: (snapshot: WhatsAppConnectionSnapshot) => void;
  onWatchdogTimeout?: (snapshot: WhatsAppConnectionSnapshot) => void;
  getMessage?: (key: WAMessageKey) => Promise<proto.IMessage | undefined>;
  cachedGroupMetadata?: (jid: string) => Promise<GroupMetadata | undefined>;
};

export type WhatsAppConnectionSnapshot = {
  connectionId: string;
  startedAt: number;
  lastInboundAt: number | null;
  lastTransportActivityAt: number;
  handledMessages: number;
  reconnectAttempts: number;
  uptimeMs: number;
};

export type WhatsAppLiveController = {
  noteTransportActivity(): void;
  getCurrentSnapshot(connection: WhatsAppLiveConnection): WhatsAppConnectionSnapshot | null;
  forceClose(reason: WebListenerCloseReason): void;
};

export type WhatsAppConnectionOptions = {
  accountId: string;
  authDir: string;
  verbose: boolean;
  keepAlive: boolean;
  heartbeatSeconds: number;
  transportTimeoutMs: number;
  messageTimeoutMs: number;
  watchdogCheckMs: number;
  reconnectPolicy: ReconnectPolicy;
  abortSignal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  isNonRetryableStatus?: (statusCode: unknown) => boolean;
  socketTiming?: WhatsAppSocketTimingOptions;
};

function createNeverResolvePromise<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

type SocketActivityEmitter = {
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  off?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
};

export function createLiveConnection(
  connectionId: string,
  sock: WASocket,
  openedAfterRecentInbound: boolean,
): WhatsAppLiveConnection {
  const placeholderListener = {} as ManagedWhatsAppListener;
  const close = createDeferred<WebListenerCloseReason>();
  return {
    connectionId,
    startedAt: Date.now(),
    sock,
    listener: placeholderListener,
    heartbeat: null,
    watchdogTimer: null,
    lastInboundAt: null,
    lastTransportActivityAt: Date.now(),
    handledMessages: 0,
    unregisterUnhandled: null,
    unregisterTransportActivity: null,
    openedAfterRecentInbound,
    backgroundTasks: new Set<Promise<unknown>>(),
    closePromise: close.promise,
    resolveClose: close.resolve,
    socketClosed: false,
  };
}

export async function closeConnectionListener(connection: WhatsAppLiveConnection) {
  connection.unregisterUnhandled?.();
  connection.unregisterTransportActivity?.();
  clearInterval(connection.heartbeat ?? undefined);
  clearInterval(connection.watchdogTimer ?? undefined);
  if (connection.backgroundTasks.size > 0) {
    await raceWithTimeout(Promise.allSettled(connection.backgroundTasks), 15_000, () => {
      getChildLogger({ module: "whatsapp" }).warn(
        "Last-route writes timed out; continuing teardown",
      );
    });
    connection.backgroundTasks.clear();
  }
  try {
    await connection.listener.close?.();
  } catch {}
}

export async function waitForConnectionClose(
  connection: WhatsAppLiveConnection | null,
  abortPromise?: Promise<"aborted">,
): Promise<WebListenerCloseReason | "aborted"> {
  if (!connection) {
    return "aborted";
  }
  const listenerClose =
    connection.listener.onClose?.catch((err: unknown) => ({
      status: 500,
      isLoggedOut: false,
      error: err,
    })) ?? createNeverResolvePromise<WebListenerCloseReason>();

  return await Promise.race([
    connection.closePromise,
    listenerClose,
    abortPromise ?? createNeverResolvePromise<"aborted">(),
  ]);
}

export function appSilenceTimeoutMs(params: WhatsAppConnectionOptions) {
  return params.messageTimeoutMs * 4;
}

export function startConnectionTimers(
  connection: WhatsAppLiveConnection,
  params: WhatsAppConnectionOptions,
  { onHeartbeat, onWatchdogTimeout }: WhatsAppOpenConnectionParams,
  controller: WhatsAppLiveController,
): void {
  if (!params.keepAlive) {
    return;
  }

  connection.heartbeat = setInterval(() => {
    const snapshot = controller.getCurrentSnapshot(connection);
    if (!snapshot) {
      return;
    }
    onHeartbeat?.(snapshot);
  }, params.heartbeatSeconds * 1000);

  connection.watchdogTimer = setInterval(() => {
    const now = Date.now();
    const transportStaleForMs = now - connection.lastTransportActivityAt;
    const appBaselineAt = connection.lastInboundAt ?? connection.startedAt;
    const appSilentForMs = now - appBaselineAt;
    const silenceThresholdMs = connection.openedAfterRecentInbound
      ? params.messageTimeoutMs
      : appSilenceTimeoutMs(params);
    if (transportStaleForMs <= params.transportTimeoutMs && appSilentForMs <= silenceThresholdMs) {
      return;
    }
    const snapshot = controller.getCurrentSnapshot(connection);
    if (!snapshot) {
      return;
    }
    onWatchdogTimeout?.(snapshot);
    controller.forceClose({
      status: 499,
      isLoggedOut: false,
      error: WHATSAPP_WATCHDOG_TIMEOUT_ERROR,
    });
  }, params.watchdogCheckMs);
}

export function attachTransportActivityListener(
  sock: WASocket,
  noteActivity: () => void,
): (() => void) | null {
  const ws = sock.ws as SocketActivityEmitter | undefined;
  if (!ws || typeof ws.on !== "function") {
    return null;
  }

  ws.on("frame", noteActivity);

  return () => {
    if (typeof ws.off === "function") {
      ws.off("frame", noteActivity);
      return;
    }
    ws.removeListener?.("frame", noteActivity);
  };
}

export async function finishSocketCleanup(
  authDir: string,
  cleanup: WhatsAppSocketCleanup,
): Promise<void> {
  if (!cleanup.socketClosed) {
    await closeWhatsAppSocketAndWait(cleanup.sock, "OpenClaw WhatsApp socket close");
    cleanup.socketClosed = true;
  }
  const queueResult = await waitForCredsSaveQueueWithTimeout(authDir);
  if (queueResult === "timed_out") {
    throw new Error("WhatsApp credential persistence did not drain before owner release");
  }
}
