import {
  ConnectErrorDetailCodes,
  DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
  GatewayProtocolClient,
  GatewayProtocolRequestError,
  LONG_OPERATION_RECEIPTS,
  type GatewayProtocolRequestOptions,
  type EventFrame,
  shouldRetryGatewayWithDeviceToken,
  resolveGatewayStartupRetryAfterMs,
  readPairingConnectErrorDetails,
} from "@openclaw/gateway-client/browser";
import type {
  GatewayScopeUpgrade,
  ScopeUpgradeBinding,
} from "@openclaw/gateway-client/scope-upgrade";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  FIRST_REPLY_TIMEOUT_MS,
  isLongOperationRequest,
} from "../../../packages/gateway-protocol/src/long-operation-receipts.ts";
import { CONTROL_UI_OPERATOR_SCOPES } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { reportBrowserAccessDenied } from "../app/browser-http.ts";
import { trackForegroundActivity } from "../app/foreground-activity.ts";
import { NativeGatewayAuthUnavailableError } from "../app/native-gateway-auth-contract.ts";
import { isRemoteControlUiIngress } from "../app/remote-ingress.ts";
import { formatConnectionErrorSummary } from "../lib/connection-error.ts";
import { clearDeviceAuthToken, storeDeviceAuthToken } from "../lib/nodes/index.ts";
import { listSessionPlacementRecoveryStorageKeys } from "../lib/sessions/session-placement-recovery-storage-scope.ts";
import { generateUUID } from "../lib/uuid.ts";
import { createBrowserGatewaySocket, probeGatewayReachability } from "./gateway-browser-socket.ts";
import { GatewayChatEvents } from "./gateway-chat-events.ts";
import {
  GatewayRequestError,
  isTrustedRetryEndpoint,
  notifyBrowserWebSocketError,
  resolveBrowserGatewayClose,
  resolveGatewayErrorDetailCode,
  toGatewayErrorInfo,
} from "./gateway-connect-errors.ts";
import {
  buildBrowserGatewayConnectPlan,
  deriveLegacyV4RecoveryScope,
  selectBrowserGatewayConnectAuth,
  CONTROL_UI_OPERATOR_ROLE,
  type ConnectPlan,
  type GatewayBrowserClientOptions,
  type GatewayEventListener,
  type GatewayHelloOk,
} from "./gateway-connect-plan.ts";
import { resolveMaxInboundSilenceMs } from "./gateway-heartbeat-policy.ts";
import { traceGatewayRequest } from "./gateway-request-trace.ts";
import { requestTalkCatalog } from "./gateway-talk-catalog.ts";
export type { EventFrame as GatewayEventFrame } from "@openclaw/gateway-client/browser";
export { GatewayRequestError, resolveGatewayErrorDetailCode };
export type {
  GatewayBrowserClientOptions,
  GatewayControlUiPluginTab,
  GatewayControlUiPluginWidgetKind,
  GatewayEventListener,
  GatewayHelloOk,
} from "./gateway-connect-plan.ts";

const CONNECT_FAILED_CLOSE_CODE = 4008;
const STARTUP_RETRY_CLOSE_CODE = 4013;
const BROWSER_WEBSOCKET_CLOSE_CODE = 1006;
const INBOUND_SILENCE_CHECK_INTERVAL_MS = 1_000;
const UNANSWERED_REQUEST_SILENCE_MS = 5_000;
const INBOUND_SILENCE_PROBE_TIMEOUT_MS = 10_000;
const STALE_OPENING_MS = 8_000;

type SilenceProbe = {
  confirmAtMs: number | null;
  deadlineMs: number;
  sent: Map<string, number>;
  abort: AbortController;
};

export class GatewayBrowserClient {
  readonly #client: GatewayProtocolClient<ConnectPlan>;
  #pendingOwner: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  #connectDispatch = Promise.withResolvers<boolean>();
  readonly #initialConnectDispatch = this.#connectDispatch.promise.then(() => undefined);
  readonly #chatEvents = new GatewayChatEvents((reason) => this.forceReconnect(reason));
  #scopeUpgradeRuntime: Promise<GatewayScopeUpgrade> | null = null;
  #connectionHello: GatewayHelloOk | null = null;
  #lastInboundActivityAtMs = 0;
  #silentSendAtMs: number | null = null;
  readonly #awaitingReply = new Map<string, number>();
  #firstReplyTimer?: ReturnType<typeof setTimeout>;
  #lastProbeRoundTripMs = 0;
  #maxInboundSilenceMs: number | null = null;
  #inboundSilenceTimer?: ReturnType<typeof setInterval>;
  #inboundSilenceProbe: SilenceProbe | null = null;
  #pendingDeviceTokenRetry = false;
  #deviceTokenRetryBudgetUsed = false;
  readonly #remoteIngress = isRemoteControlUiIngress();
  #nativeAuthAbort: AbortController | null = null;
  #nativeAuthError: GatewayRequestError | null = null;
  #recovery = { value: "", resolved: false, generation: 0 };
  #scopeUpgradeBinding: ScopeUpgradeBinding | null = null;
  #reachabilityProbe: AbortController | null = null;
  #pendingPairing: { requestId: string; deviceId: string } | null = null;
  #pairingFailure: GatewayRequestError | null = null;
  #catalogRetryAbort = new AbortController();
  #openingStartedAtMs = 0;
  #startupRetryPending = false;

  #opts: GatewayBrowserClientOptions;

  constructor(opts: GatewayBrowserClientOptions) {
    this.#opts = opts;
    if (this.#remoteIngress) {
      Object.assign(this.#opts, {
        token: undefined,
        password: undefined,
        bootstrapToken: undefined,
        bootstrapProfile: undefined,
        nativeConnectAuth: undefined,
        scopes: [],
      });
    }
    this.#client = new GatewayProtocolClient<ConnectPlan>({
      createSocket: (handlers) => {
        this.#openingStartedAtMs = Date.now();
        this.#startupRetryPending = false;
        this.#opts.onConnecting?.();
        this.#catalogRetryAbort.abort();
        this.#catalogRetryAbort = new AbortController();
        this.#connectionHello = null;
        this.#pendingPairing = null;
        this.#pairingFailure = null;
        this.#reachabilityProbe?.abort();
        this.#reachabilityProbe = null;
        this.#chatEvents.clear();
        return createBrowserGatewaySocket(this.#opts.url, handlers);
      },
      createRequestId: generateUUID,
      createRequestError: (error) =>
        new GatewayRequestError({
          code: error.code ?? "UNAVAILABLE",
          message: error.message ?? "request failed",
          details: error.details,
          retryable: error.retryable,
          retryAfterMs: error.retryAfterMs,
        }),
      buildConnectPlan: ({ nonce, challengeTs, generation, serverCapabilities, assertCurrent }) =>
        this.#buildConnectPlan(nonce, challengeTs, generation, serverCapabilities, assertCurrent),
      buildConnectParams: (plan) => plan.params,
      onConnectPlanError: (error) => {
        if (this.#opts.nativeConnectAuth) {
          this.#nativeAuthError =
            error instanceof GatewayRequestError
              ? error
              : new GatewayRequestError({
                  code: "UNAVAILABLE",
                  message: formatConnectionErrorSummary(error),
                  retryable: error instanceof NativeGatewayAuthUnavailableError,
                  retryAfterMs:
                    error instanceof NativeGatewayAuthUnavailableError
                      ? error.retryAfterMs
                      : undefined,
                });
          return {
            closeCode: CONNECT_FAILED_CLOSE_CODE,
            closeReason: "native authorization unavailable",
            stop: !this.#nativeAuthError.retryable,
          };
        }
        return { closeCode: CONNECT_FAILED_CLOSE_CODE, closeReason: "connect failed" };
      },
      onConnectHello: (hello, context) => this.#handleConnectHello(hello, context.plan),
      onHello: (hello) => this.#opts.onHello?.(hello),
      onConnectFailure: (error, context) => this.#handleConnectFailure(error, context.plan),
      resolveClose: (context) =>
        resolveBrowserGatewayClose(
          context,
          this.#nativeAuthError,
          this.#pairingFailure,
          this.#pendingDeviceTokenRetry,
        ),
      onClose: (context, decision) => {
        this.#retireConnection(context.generation + 1);
        const error = decision.pendingError;
        this.#pendingPairing = null;
        if (decision.notify) {
          const info = {
            code: context.code,
            reason: context.reason,
            error: error instanceof GatewayRequestError ? toGatewayErrorInfo(error) : undefined,
            willRetry: decision.retry,
          };
          if (
            decision.retry &&
            !context.socketOpened &&
            context.code === BROWSER_WEBSOCKET_CLOSE_CODE &&
            !context.reason &&
            !info.error
          ) {
            const probe = new AbortController();
            this.#reachabilityProbe = probe;
            const timeout = setTimeout(() => probe.abort(), 1_000);
            void probeGatewayReachability(this.#opts.url, probe.signal)
              .then((reachability) => {
                clearTimeout(timeout);
                if (this.#reachabilityProbe === probe) {
                  this.#reachabilityProbe = null;
                  const result = probe.signal.aborted ? "unavailable" : reachability;
                  if (result === "access-denied") {
                    reportBrowserAccessDenied();
                  }
                  this.#opts.onClose?.({ ...info, ...(result === "live" ? { busy: true } : {}) });
                }
              })
              .catch((callbackError: unknown) =>
                console.error("[gateway] close handler error:", callbackError),
              );
          } else {
            this.#opts.onClose?.(info);
          }
        }
      },
      onReconnectScheduled: (delayMs) => this.#opts.onReconnectScheduled?.(delayMs),
      onSocketFactoryError: (error) => {
        this.#retirePendingOwner();
        this.#retireConnectDispatch();
        this.#pendingDeviceTokenRetry = false;
        notifyBrowserWebSocketError(error, this.#opts);
      },
      onEvent: (event) => {
        if (this.#pendingOwner) {
          return;
        }
        if (this.#pendingPairing) {
          this.#handlePairingResolution(event);
          return;
        }
        this.#chatEvents.dispatch(event, this.#opts.onEvent);
      },
      onGap: (info) => this.#opts.onGap?.(info),
      onActivity: (responseId) => {
        this.#lastInboundActivityAtMs = Date.now();
        this.#silentSendAtMs = null;
        this.#clearInboundSilenceProbe(responseId);
        if (responseId !== undefined) {
          const oldest = this.#awaitingReply.keys().next().value;
          if (this.#awaitingReply.delete(responseId) && responseId === oldest) {
            this.#armFirstReplyTimer();
          }
        }
      },
      onRequestTiming: (timing) => this.#opts.onRequestTiming?.(timing),
      traceRequest: traceGatewayRequest,
      onTiming: ({ phase }) => {
        if (phase === "request-sent") {
          this.#connectDispatch.resolve(true);
        }
      },
      onCallbackError: (label, error) => console.error(`[gateway] ${label} handler error:`, error),
      handshake: { mode: "require-challenge", timeoutMs: DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS },
      reconnect: { initialMs: 800, multiplier: 1.7, maxMs: 15_000 },
      nowMs: () => performance.now(),
    });
  }

  static preconnect(url: string) {
    const client = new GatewayBrowserClient({ url });
    if (client.#remoteIngress) {
      return undefined;
    }
    const href = globalThis.location?.href;
    const pending = Promise.withResolvers<void>();
    client.#pendingOwner = pending;
    client.start();
    return {
      client,
      adopt(options: GatewayBrowserClientOptions): GatewayBrowserClient | null {
        if (
          client.#pendingOwner !== pending ||
          options.url !== url ||
          globalThis.location?.href !== href
        ) {
          client.stop();
          return null;
        }
        client.#opts = options;
        client.#pendingOwner = undefined;
        pending.resolve();
        return client;
      },
    };
  }

  get instanceId(): string | undefined {
    return this.#opts.instanceId;
  }

  get gatewayUrl(): string {
    return this.#opts.url;
  }

  start() {
    this.#client.start();
  }

  stop() {
    this.#retirePendingOwner();
    this.#retireConnection(this.#recovery.generation + 1);
    this.#reachabilityProbe?.abort();
    this.#reachabilityProbe = null;
    this.#client.stop();
    this.cancelScopeUpgrade();
    this.#pendingDeviceTokenRetry = false;
    this.#deviceTokenRetryBudgetUsed = false;
  }

  #retirePendingOwner() {
    const pending = this.#pendingOwner;
    this.#pendingOwner = undefined;
    pending?.resolve();
  }

  get connected() {
    return this.#client.connected;
  }

  #retireConnectDispatch() {
    this.#connectDispatch.resolve(false);
    this.#connectDispatch = Promise.withResolvers<boolean>();
  }

  get connectSent(): Promise<boolean> {
    return this.#connectDispatch.promise;
  }

  get initialConnectSent(): Promise<void> {
    return this.#initialConnectDispatch;
  }

  get auth() {
    return this.#connectionHello?.auth ?? null;
  }

  get hello() {
    return this.#connectionHello;
  }

  get needsWakeReconnect() {
    if (
      this.#pendingPairing ||
      this.#pairingFailure ||
      this.#startupRetryPending ||
      this.#client.opening
    ) {
      return false;
    }
    return (
      !this.#client.connected ||
      (this.#maxInboundSilenceMs !== null &&
        Date.now() - this.#lastInboundActivityAtMs >= this.#maxInboundSilenceMs)
    );
  }

  get needsReachabilityReconnect(): boolean {
    if (this.#pendingPairing || this.#pairingFailure || this.#startupRetryPending) {
      return false;
    }
    return this.#client.opening
      ? Date.now() - this.#openingStartedAtMs >= STALE_OPENING_MS
      : !this.#client.connected;
  }

  get connectionGeneration(): number {
    return this.#recovery.generation;
  }

  get recoveryScope() {
    return this.#recovery.value;
  }

  #offlineStorageRetired = false;

  get offlineRecoveryRetired(): boolean {
    return this.#offlineStorageRetired;
  }

  get offlineRecoveryScope(): string | undefined {
    return this.#opts.offlineRecoveryScope;
  }

  retireOfflineRecoveryScope(): void {
    this.#opts.offlineRecoveryScope = undefined;
    this.#offlineStorageRetired = true;
  }

  get recoveryScopeReady() {
    return this.#recovery.resolved;
  }

  get scopeUpgradeReady() {
    return this.connected && this.#scopeUpgradeBinding !== null;
  }

  async #buildConnectPlan(
    connectNonce: string | null,
    connectChallengeTs: number | null | undefined,
    generation: number,
    serverCapabilities: readonly string[],
    assertCurrent: () => void,
  ): Promise<ConnectPlan> {
    const pending = this.#pendingOwner;
    if (pending) {
      await pending.promise;
      assertCurrent();
    }
    this.#nativeAuthError = null;
    this.#recovery = { ...this.#recovery, generation, resolved: false };
    this.#nativeAuthAbort?.abort();
    this.#nativeAuthAbort = new AbortController();
    const plan = await buildBrowserGatewayConnectPlan({
      opts: this.#opts,
      connectNonce,
      connectChallengeTs,
      generation,
      serverCapabilities,
      nativeSignal: this.#nativeAuthAbort.signal,
      selectAuth: (input) =>
        selectBrowserGatewayConnectAuth(
          this.#opts,
          input,
          this.#remoteIngress,
          this.#pendingDeviceTokenRetry,
        ),
    });
    if (this.#pendingDeviceTokenRetry && plan.selectedAuth.authDeviceToken) {
      this.#pendingDeviceTokenRetry = false;
    }
    return plan;
  }

  #handleConnectHello(hello: GatewayHelloOk, plan: ConnectPlan) {
    this.#connectionHello = hello;
    this.#recovery.value = hello.auth?.recoveryScope ?? "";
    this.#opts.offlineRecoveryScope = hello.auth?.recoveryScope;
    this.#offlineStorageRetired = false;
    this.#initializeInboundActivity(hello.policy?.tickIntervalMs);
    this.#pendingDeviceTokenRetry = false;
    this.#deviceTokenRetryBudgetUsed = false;
    this.#opts.bootstrapToken = undefined;
    this.#opts.bootstrapProfile = undefined;
    this.#scopeUpgradeBinding =
      !this.#remoteIngress && plan.deviceIdentity
        ? {
            clientId: plan.params.client.id,
            deviceId: plan.deviceIdentity.deviceId,
            role: plan.params.role ?? CONTROL_UI_OPERATOR_ROLE,
          }
        : null;
    if (!this.#remoteIngress && hello?.auth?.deviceToken && plan.deviceIdentity) {
      const role = hello.auth.role ?? plan.params.role ?? CONTROL_UI_OPERATOR_ROLE;
      const scopes =
        role === plan.params.role && hello.auth.deviceToken === plan.selectedAuth.storedToken
          ? (plan.selectedAuth.storedScopes ?? hello.auth.scopes ?? [])
          : (hello.auth.scopes ?? []);
      storeDeviceAuthToken({
        deviceId: plan.deviceIdentity.deviceId,
        gatewayUrl: this.#opts.url,
        role,
        token: hello.auth.deviceToken,
        scopes,
      });
      if (hello.auth.method === "bootstrap-token") {
        this.#opts.token = undefined;
        this.#opts.password = undefined;
        this.stop();
        this.start();
        return;
      }
    }
    void this.#resolveRecoveryScope(hello, plan);
  }

  async #resolveRecoveryScope(hello: GatewayHelloOk, plan: ConnectPlan) {
    const serverScope = hello.auth?.recoveryScope;
    const legacyScope = await deriveLegacyV4RecoveryScope(
      this.#remoteIngress
        ? undefined
        : (hello.auth?.deviceToken ??
            plan.selectedAuth.authDeviceToken ??
            plan.selectedAuth.resolvedDeviceToken ??
            plan.selectedAuth.authToken),
    );
    const migrateRecoveryScope =
      serverScope &&
      hello.auth?.recoveryMigrationAllowed === true &&
      legacyScope &&
      listSessionPlacementRecoveryStorageKeys(this.#opts.url, legacyScope).length > 0
        ? (await import("../lib/sessions/session-placement-recovery-migration.runtime.ts")).default
        : undefined;
    if (plan.generation !== this.#recovery.generation || !this.#client.connected) {
      return;
    }
    migrateRecoveryScope?.(this.#opts.url, legacyScope, serverScope!);
    this.#recovery.value = serverScope ?? legacyScope;
    this.#recovery.resolved = true;
    this.#opts.offlineRecoveryScope = this.#recovery.value || undefined;
    this.#opts.onRecoveryScopeChange?.();
  }

  #initializeInboundActivity(tickIntervalMs: number | undefined): void {
    this.#maxInboundSilenceMs = resolveMaxInboundSilenceMs(tickIntervalMs);
    this.#lastInboundActivityAtMs = Date.now();
    this.#inboundSilenceTimer = setInterval(
      () => this.checkInboundSilence(),
      INBOUND_SILENCE_CHECK_INTERVAL_MS,
    );
  }

  #armFirstReplyTimer(): void {
    clearTimeout(this.#firstReplyTimer);
    const deadline = this.#awaitingReply.values().next().value;
    if (deadline !== undefined) {
      this.#firstReplyTimer = setTimeout(() => {
        this.#firstReplyTimer = undefined;
        this.checkInboundSilence();
      }, deadline - Date.now());
    }
  }

  checkInboundSilence(wake?: boolean): void {
    const lastActivityAtMs = this.#lastInboundActivityAtMs;
    if (!this.connected || this.#maxInboundSilenceMs === null) {
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      this.#clearInboundSilenceProbe();
      return;
    }
    const now = Date.now();
    if (this.#pendingPairing) {
      if (now - lastActivityAtMs >= this.#maxInboundSilenceMs) {
        this.forceReconnect("pairing heartbeat timeout");
      }
      return;
    }
    if (this.#firstReplyTimer === undefined && this.#awaitingReply.size > 0) {
      this.forceReconnect("gateway first reply timeout");
      return;
    }
    let probe = this.#inboundSilenceProbe;
    if (probe && now >= probe.deadlineMs) {
      if (!wake) {
        this.forceReconnect("inbound silence probe timeout");
        return;
      }
      this.#clearInboundSilenceProbe();
      probe = null;
    }
    if (probe) {
      if (probe.confirmAtMs === null || now < probe.confirmAtMs) {
        return;
      }
      probe.confirmAtMs = null;
    } else {
      if (
        !wake &&
        now - lastActivityAtMs < this.#maxInboundSilenceMs &&
        (this.#silentSendAtMs === null ||
          now - this.#silentSendAtMs < UNANSWERED_REQUEST_SILENCE_MS)
      ) {
        return;
      }
      const timeoutMs = Math.max(
        INBOUND_SILENCE_PROBE_TIMEOUT_MS,
        Math.min(this.#maxInboundSilenceMs, 3 * this.#lastProbeRoundTripMs),
      );
      const confirmAtMs = now + Math.ceil(timeoutMs / 2);
      probe = {
        confirmAtMs,
        deadlineMs: confirmAtMs + timeoutMs,
        sent: new Map(),
        abort: new AbortController(),
      };
      this.#inboundSilenceProbe = probe;
    }
    void this.#client
      .request(
        "health",
        { probe: false },
        {
          timeoutMs: probe.deadlineMs - now,
          signal: probe.abort.signal,
          onSent: (id) => probe.sent.set(id, now),
        },
      )
      .catch(() => {
        if (this.#inboundSilenceProbe === probe) {
          this.checkInboundSilence();
        }
      });
  }

  #clearInboundSilenceProbe(responseId?: string): void {
    const probe = this.#inboundSilenceProbe;
    if (!probe) {
      return;
    }
    this.#inboundSilenceProbe = null;
    const sent = responseId === undefined ? undefined : probe.sent.get(responseId);
    if (sent === undefined) {
      probe.abort.abort();
      return;
    }
    const now = this.#lastInboundActivityAtMs;
    if (now <= probe.deadlineMs) {
      this.#lastProbeRoundTripMs = Math.max(0, now - sent);
    }
    queueMicrotask(() => probe.abort.abort());
  }

  #retireConnection(generation: number): void {
    this.#retireConnectDispatch();
    this.#catalogRetryAbort.abort();
    this.#connectionHello = null;
    this.#nativeAuthAbort?.abort();
    this.#chatEvents.clear();
    this.#recovery = { ...this.#recovery, generation, resolved: false };
    this.#scopeUpgradeBinding = null;
    clearInterval(this.#inboundSilenceTimer);
    this.#inboundSilenceTimer = undefined;
    this.#clearInboundSilenceProbe();
    this.#silentSendAtMs = null;
    clearTimeout(this.#firstReplyTimer);
    this.#awaitingReply.clear();
    this.#lastProbeRoundTripMs = 0;
    this.#maxInboundSilenceMs = null;
  }

  #handleConnectFailure(err: GatewayProtocolRequestError, plan: ConnectPlan) {
    const pairing = readPairingConnectErrorDetails(err.details);
    if (
      err instanceof GatewayRequestError &&
      pairing?.waitForResolution &&
      pairing.requestId &&
      pairing.deviceId &&
      pairing.deviceId === plan.deviceIdentity?.deviceId
    ) {
      this.#pendingPairing = { requestId: pairing.requestId, deviceId: pairing.deviceId };
      if (pairing.tickIntervalMs !== undefined) {
        this.#initializeInboundActivity(pairing.tickIntervalMs);
      }
      this.#opts.onClose?.({
        code: CONNECT_FAILED_CLOSE_CODE,
        reason: "pairing approval pending",
        error: toGatewayErrorInfo(err),
        willRetry: true,
      });
      return {
        closeCode: CONNECT_FAILED_CLOSE_CODE,
        closeReason: "pairing approval pending",
        keepOpen: true,
      };
    }
    const connectErrorCode =
      err instanceof GatewayRequestError ? resolveGatewayErrorDetailCode(err) : null;
    if (
      shouldRetryGatewayWithDeviceToken({
        retryBudgetUsed: this.#deviceTokenRetryBudgetUsed,
        currentDeviceToken: plan.selectedAuth.authDeviceToken,
        explicitToken: plan.explicitGatewayToken,
        storedToken: plan.selectedAuth.storedToken,
        trustedEndpoint: Boolean(plan.deviceIdentity) && isTrustedRetryEndpoint(this.#opts.url),
        errorDetails: err instanceof GatewayRequestError ? err.details : undefined,
      })
    ) {
      this.#pendingDeviceTokenRetry = true;
      this.#deviceTokenRetryBudgetUsed = true;
    }
    const usedStoredDeviceToken =
      Boolean(plan.selectedAuth.storedToken) &&
      (plan.selectedAuth.resolvedDeviceToken === plan.selectedAuth.storedToken ||
        plan.selectedAuth.authDeviceToken === plan.selectedAuth.storedToken);
    if (
      usedStoredDeviceToken &&
      plan.deviceIdentity &&
      (connectErrorCode === ConnectErrorDetailCodes.AUTH_DEVICE_TOKEN_MISMATCH ||
        connectErrorCode === ConnectErrorDetailCodes.AUTH_DEVICE_TOKEN_STALE ||
        connectErrorCode === ConnectErrorDetailCodes.AUTH_DEVICE_TOKEN_LEGACY)
    ) {
      clearDeviceAuthToken({
        deviceId: plan.deviceIdentity.deviceId,
        gatewayUrl: this.#opts.url,
        role: plan.params.role ?? CONTROL_UI_OPERATOR_ROLE,
      });
    }
    const startupRetryAfterMs = resolveGatewayStartupRetryAfterMs(err);
    if (startupRetryAfterMs !== null) {
      this.#startupRetryPending = true;
      return {
        closeCode: STARTUP_RETRY_CLOSE_CODE,
        closeReason: "gateway starting",
        reconnectDelayMs: Math.ceil(startupRetryAfterMs * (1 + Math.random() * 0.2)),
      };
    }
    return { closeCode: CONNECT_FAILED_CLOSE_CODE, closeReason: "connect failed" };
  }

  #handlePairingResolution(event: EventFrame): void {
    if (event.event !== "device.pair.resolved" || !this.#pendingPairing) {
      return;
    }
    const payload = event.payload;
    if (
      !isRecord(payload) ||
      payload.requestId !== this.#pendingPairing.requestId ||
      payload.deviceId !== this.#pendingPairing.deviceId
    ) {
      return;
    }
    const decision = payload.decision;
    if (decision !== "approved" && decision !== "rejected" && decision !== "expired") {
      return;
    }
    if (decision === "rejected" || decision === "expired") {
      this.#pairingFailure = new GatewayRequestError({
        code: "NOT_PAIRED",
        message:
          decision === "rejected"
            ? "This browser’s access request was declined."
            : "This browser’s access request expired.",
        details: {
          code:
            decision === "rejected"
              ? ConnectErrorDetailCodes.PAIRING_REJECTED
              : ConnectErrorDetailCodes.PAIRING_EXPIRED,
          ...this.#pendingPairing,
          pauseReconnect: true,
        },
      });
    }
    this.#client.closeSocket(CONNECT_FAILED_CLOSE_CODE, `pairing ${decision}`);
  }

  get #supportsReceipts() {
    return this.#connectionHello?.features?.capabilities?.includes(LONG_OPERATION_RECEIPTS);
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: GatewayProtocolRequestOptions & { detachedCommand?: true },
  ): Promise<T> {
    const longOperation = isLongOperationRequest(method, params);
    const requestOptions: GatewayProtocolRequestOptions = {
      ...options,
      timeoutMs:
        options?.detachedCommand && this.#supportsReceipts
          ? FIRST_REPLY_TIMEOUT_MS
          : options?.timeoutMs,
      expectFinal: longOperation || options?.expectFinal,
      onSent: (requestId) => {
        const now = Date.now();
        this.#silentSendAtMs ??= now;
        if ((!longOperation && !options?.detachedCommand) || this.#supportsReceipts) {
          this.#awaitingReply.set(requestId, now + FIRST_REPLY_TIMEOUT_MS);
          if (this.#awaitingReply.size === 1) {
            this.#armFirstReplyTimer();
          }
        }
        options?.onSent?.(requestId);
      },
    };
    const request =
      method === "talk.catalog"
        ? requestTalkCatalog<T>(
            (retryOptions) =>
              this.#chatEvents.request<T>(this.#client, method, params, retryOptions),
            this.#catalogRetryAbort.signal,
            requestOptions,
          )
        : this.#chatEvents.request<T>(this.#client, method, params, requestOptions);
    return trackForegroundActivity(request);
  }

  async requestScopeUpgrade(options: { onPending?: (requestId: string) => void } = {}) {
    const binding = this.#scopeUpgradeBinding;
    if (!this.connected || !binding) {
      throw new Error("scope upgrade requires a connected browser device");
    }
    const runtime = await this.#loadScopeUpgradeRuntime();
    return runtime.requestScopeUpgrade({
      binding,
      scopes: CONTROL_UI_OPERATOR_SCOPES,
      onPending: options.onPending,
    });
  }

  cancelScopeUpgrade(): void {
    void this.#scopeUpgradeRuntime
      ?.then((runtime) => runtime.cancelScopeUpgrade())
      .catch(() => undefined);
  }

  #loadScopeUpgradeRuntime(): Promise<GatewayScopeUpgrade> {
    return (this.#scopeUpgradeRuntime ??= import("./gateway-scope-upgrade.runtime.ts")
      .then(({ createGatewayScopeUpgradeRuntime }) =>
        createGatewayScopeUpgradeRuntime({
          gatewayUrl: this.#opts.url,
          request: (method, params, options) => this.request(method, params, options),
          reconnect: () => this.forceReconnect("scope upgrade approved"),
        }),
      )
      .catch((error: unknown) => {
        this.#scopeUpgradeRuntime = null;
        throw error;
      }));
  }

  addEventListener(listener: GatewayEventListener): () => void {
    return this.#client.addEventListener((event) => this.#chatEvents.dispatch(event, listener));
  }

  forceReconnect(reason: string): void {
    this.#client.closeSocket(4000, reason);
  }
}
