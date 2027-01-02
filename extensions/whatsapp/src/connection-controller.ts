import type { WASocket } from "baileys";
import { WhatsAppConnectionLifecycle } from "./connection-lifecycle.js";
import {
  appSilenceTimeoutMs,
  waitForConnectionClose,
  type WhatsAppConnectionOptions,
  type WhatsAppConnectionSnapshot,
  type WhatsAppLiveConnection,
  type WhatsAppOpenConnectionParams,
} from "./connection-live.js";
import { LOGGED_OUT_STATUS } from "./connection-login.js";
import { resolveComparableIdentity, type WhatsAppSelfIdentity } from "./identity.js";
import type { ActiveWebListener, WebListenerCloseReason } from "./inbound/types.js";
import { computeBackoff, sleepWithAbort } from "./reconnect.js";
import { formatError, getStatusCode } from "./session.js";

export {
  type ManagedWhatsAppListener,
  WHATSAPP_WATCHDOG_TIMEOUT_ERROR,
} from "./connection-live.js";
export {
  closeWaSocket,
  waitForWhatsAppLoginResult,
  WHATSAPP_LOGGED_OUT_QR_MESSAGE,
} from "./connection-login.js";

type NormalizedConnectionCloseReason = {
  statusCode?: number;
  statusLabel: number | "unknown";
  isLoggedOut: boolean;
  error?: unknown;
  errorText: string;
};

type WhatsAppConnectionCloseDecision = {
  action: "stop" | "retry";
  delayMs?: number;
  reconnectAttempts: number;
  healthState: "logged-out" | "conflict" | "stopped" | "reconnecting";
  normalized: NormalizedConnectionCloseReason;
};

type WhatsAppReconnectAttemptDecision = {
  action: "stop" | "retry";
  delayMs?: number;
  reconnectAttempts: number;
  healthState: "stopped" | "reconnecting";
};

export class WhatsAppConnectionController {
  readonly accountId: string;
  readonly authDir: string;
  readonly socketRef: { current: WASocket | null };

  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly isNonRetryableStatus: (statusCode: unknown) => boolean;
  private readonly abortPromise?: Promise<"aborted">;
  private readonly lifecycle: WhatsAppConnectionLifecycle;
  private reconnectAttempts = 0;
  private lastHandledInboundAt: number | null = null;

  constructor(private readonly params: WhatsAppConnectionOptions) {
    this.accountId = params.accountId;
    this.authDir = params.authDir;
    this.sleep = params.sleep ?? sleepWithAbort;
    this.isNonRetryableStatus = params.isNonRetryableStatus ?? (() => false);
    this.lifecycle = new WhatsAppConnectionLifecycle(
      params,
      this,
      () =>
        this.reconnectAttempts > 0 &&
        this.lastHandledInboundAt !== null &&
        Date.now() - this.lastHandledInboundAt <= appSilenceTimeoutMs(params),
    );
    this.socketRef = this.lifecycle.socketRef;
    const abortSignal = params.abortSignal;
    if (abortSignal) {
      this.abortPromise = new Promise<"aborted">((resolve) => {
        const stop = () => {
          resolve("aborted");
          this.lifecycle.abort(abortSignal.reason);
        };
        if (abortSignal.aborted) {
          stop();
        } else {
          abortSignal.addEventListener("abort", stop, { once: true });
        }
      });
    }
  }

  private get current() {
    return this.lifecycle.current;
  }

  getActiveListener(): ActiveWebListener | null {
    return this.current?.listener ?? null;
  }

  getCurrentSock(): WASocket | null {
    return this.socketRef.current;
  }

  getSelfIdentity(): WhatsAppSelfIdentity | null {
    const user = this.socketRef.current?.user;
    if (!user) {
      return null;
    }
    const jid = user.id ?? null;
    const lid = user.lid ?? null;
    if (!jid && !lid) {
      return null;
    }
    const resolved = resolveComparableIdentity({ jid, lid }, this.authDir);
    return { jid: resolved.jid, lid: resolved.lid, e164: resolved.e164 };
  }

  getReconnectAttempts(): number {
    return this.reconnectAttempts;
  }

  isStopRequested(): boolean {
    return this.params.abortSignal?.aborted === true;
  }

  shouldRetryDisconnect(): boolean {
    return this.params.keepAlive && !this.isStopRequested() && !this.lifecycle.retrySignal.aborted;
  }

  getDisconnectRetryAbortSignal(): AbortSignal {
    return this.lifecycle.retrySignal;
  }

  noteInbound(timestamp = Date.now()): void {
    if (!this.current) {
      return;
    }
    this.current.handledMessages += 1;
    this.current.lastInboundAt = timestamp;
    this.current.lastTransportActivityAt = timestamp;
    this.current.openedAfterRecentInbound = false;
    this.lastHandledInboundAt = timestamp;
  }

  noteTransportActivity(timestamp = Date.now()): void {
    if (!this.current) {
      return;
    }
    this.current.lastTransportActivityAt = timestamp;
  }

  getCurrentSnapshot(
    connection: WhatsAppLiveConnection | null = this.current,
  ): WhatsAppConnectionSnapshot | null {
    if (!connection) {
      return null;
    }
    return {
      connectionId: connection.connectionId,
      startedAt: connection.startedAt,
      lastInboundAt: connection.lastInboundAt,
      lastTransportActivityAt: connection.lastTransportActivityAt,
      handledMessages: connection.handledMessages,
      reconnectAttempts: this.reconnectAttempts,
      uptimeMs: Date.now() - connection.startedAt,
    };
  }

  setUnhandledRejectionCleanup(unregister: (() => void) | null): void {
    if (!this.current) {
      unregister?.();
      return;
    }
    this.current.unregisterUnhandled?.();
    this.current.unregisterUnhandled = unregister;
  }

  async openConnection(params: WhatsAppOpenConnectionParams): Promise<WhatsAppLiveConnection> {
    return await this.lifecycle.openConnection(params);
  }

  async waitForClose(): Promise<WebListenerCloseReason | "aborted"> {
    return await waitForConnectionClose(this.current, this.abortPromise);
  }

  normalizeCloseReason(reason: WebListenerCloseReason): NormalizedConnectionCloseReason {
    const statusCode = reason?.status ?? undefined;
    return {
      statusCode,
      statusLabel: typeof statusCode === "number" ? statusCode : "unknown",
      isLoggedOut: reason.isLoggedOut,
      error: reason?.error,
      errorText: formatError(reason),
    };
  }

  resolveCloseDecision(
    reason: WebListenerCloseReason | "aborted",
  ): WhatsAppConnectionCloseDecision | "aborted" {
    if (reason === "aborted" || this.isStopRequested()) {
      return "aborted";
    }

    const current = this.current;
    if (current && Date.now() - current.startedAt > this.params.heartbeatSeconds * 1000) {
      this.reconnectAttempts = 0;
    }

    const normalized = this.normalizeCloseReason(reason);
    if (normalized.isLoggedOut) {
      return {
        action: "stop",
        reconnectAttempts: this.reconnectAttempts,
        healthState: "logged-out",
        normalized,
      };
    }

    if (this.isNonRetryableStatus(normalized.statusCode)) {
      return {
        action: "stop",
        reconnectAttempts: this.reconnectAttempts,
        healthState: "conflict",
        normalized,
      };
    }

    return { ...this.consumeReconnectAttempt(), normalized };
  }

  resolveSetupErrorDecision(error: unknown): WhatsAppConnectionCloseDecision | "aborted" | null {
    const statusCode = getStatusCode(error);
    if (typeof statusCode !== "number") {
      return null;
    }

    return this.resolveCloseDecision({
      status: statusCode,
      isLoggedOut: statusCode === LOGGED_OUT_STATUS,
      error,
    });
  }

  consumeReconnectAttempt(): WhatsAppReconnectAttemptDecision {
    this.reconnectAttempts += 1;
    if (
      this.params.reconnectPolicy.maxAttempts > 0 &&
      this.reconnectAttempts >= this.params.reconnectPolicy.maxAttempts
    ) {
      return {
        action: "stop",
        reconnectAttempts: this.reconnectAttempts,
        healthState: "stopped",
      };
    }

    return {
      action: "retry",
      delayMs: computeBackoff(this.params.reconnectPolicy, this.reconnectAttempts),
      reconnectAttempts: this.reconnectAttempts,
      healthState: "reconnecting",
    };
  }

  forceClose(reason: WebListenerCloseReason): void {
    const connection = this.current;
    if (!connection) {
      return;
    }
    connection.resolveClose(reason);
    connection.listener.signalClose?.(reason);
  }

  async closeCurrentConnection(): Promise<void> {
    await this.lifecycle.closeCurrentConnection();
  }

  async waitBeforeRetry(delayMs: number): Promise<void> {
    await this.sleep(delayMs, this.params.abortSignal);
  }

  async shutdown(): Promise<void> {
    await this.lifecycle.shutdown();
  }
}
