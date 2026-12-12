import {
  ConnectErrorDetailCodes,
  DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
  GatewayProtocolClient,
  GatewayProtocolRequestError,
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
  CONTROL_UI_OPERATOR_ROLE,
  type ConnectPlan,
  type GatewayBrowserClientOptions,
  type GatewayEventListener,
  type GatewayHelloOk,
} from "./gateway-connect-plan.ts";
import { resolveMaxInboundSilenceMs } from "./gateway-heartbeat-policy.ts";
import type { GatewayHelloFeatureCatalog } from "./gateway-hello-feature-catalog.ts";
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

// 4008 = application-defined code (browser rejects 1008 "Policy Violation")
const CONNECT_FAILED_CLOSE_CODE = 4008;
const STARTUP_RETRY_CLOSE_CODE = 4013;
const BROWSER_WEBSOCKET_CLOSE_CODE = 1006;
const INBOUND_SILENCE_CHECK_INTERVAL_MS = 1_000;
// Unanswered sends need a quicker liveness check even after their requests time out.
const UNANSWERED_REQUEST_SILENCE_MS = 5_000;
const INBOUND_SILENCE_PROBE_TIMEOUT_MS = 10_000;
const STALE_OPENING_MS = 8_000;

export class GatewayBrowserClient {
  private readonly client: GatewayProtocolClient<ConnectPlan>;
  private pendingOwner: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  private connectDispatch = Promise.withResolvers<boolean>();
  private readonly initialConnectDispatch = this.connectDispatch.promise.then(() => undefined);
  private readonly chatEvents = new GatewayChatEvents((reason) => this.forceReconnect(reason));
  private scopeUpgradeRuntime: Promise<GatewayScopeUpgrade> | null = null;
  private helloFeatureCatalog?: GatewayHelloFeatureCatalog | false;
  private pendingFeatures?: GatewayHelloOk["features"];
  private connectionHello: GatewayHelloOk | null = null;
  private lastInboundActivityAtMs: number | null = null;
  private firstUnansweredRequestAtMs: number | null = null;
  private maxInboundSilenceMs: number | null = null;
  private inboundSilenceTimer: ReturnType<typeof setInterval> | null = null;
  private inboundSilenceProbe: {
    activityAtMs: number;
    deadlineMs: number;
    abort: AbortController;
  } | null = null;
  private deviceTokenRetry: "pending" | "spent" | undefined;
  private readonly remoteIngress = isRemoteControlUiIngress();
  private localConnectError: GatewayRequestError | null = null;
  // Close/stop advances this generation before another socket can make stale hello work look active.
  private recovery = { value: "", resolved: false, generation: 0 };
  private scopeUpgradeBinding: ScopeUpgradeBinding | null = null;
  private reachabilityProbe: AbortController | null = null;
  private pendingPairing: { requestId: string; deviceId: string } | null = null;
  private pairingFailure: GatewayRequestError | null = null;
  private catalogRetryAbort?: AbortController;
  private openingStartedAtMs = 0;
  private startupRetryPending = false;

  constructor(private opts: GatewayBrowserClientOptions) {
    if (this.remoteIngress) {
      // The ingress owns admission and supplies its scope ceiling for an empty request.
      Object.assign(this.opts, {
        token: undefined,
        password: undefined,
        bootstrapToken: undefined,
        bootstrapProfile: undefined,
        nativeConnectAuth: undefined,
        scopes: [],
      });
    }
    this.client = new GatewayProtocolClient<ConnectPlan>({
      createSocket: (handlers) => {
        this.openingStartedAtMs = Date.now();
        this.startupRetryPending = false;
        this.opts.onConnecting?.();
        this.pairingFailure = null;
        this.reachabilityProbe?.abort();
        this.reachabilityProbe = null;
        return createBrowserGatewaySocket(this.opts.url, handlers);
      },
      createRequestId: generateUUID,
      createRequestError: (error) => new GatewayRequestError(error),
      buildConnectPlan: async (context) => {
        const pending = this.pendingOwner;
        if (pending) {
          await pending.promise;
          // A timeout may have replaced this socket while its owner was loading.
          context.assertCurrent();
        }
        this.localConnectError = null;
        this.recovery = { ...this.recovery, generation: context.generation, resolved: false };
        const plan = await buildBrowserGatewayConnectPlan({
          opts: this.opts,
          ...context,
          remoteIngress: this.remoteIngress,
          pendingDeviceTokenRetry: this.deviceTokenRetry === "pending",
        });
        if (this.helloFeatureCatalog) {
          plan.params.caps = this.helloFeatureCatalog.offer(plan.params.caps);
        } else if (this.helloFeatureCatalog !== false) {
          (plan.params.caps ??= []).push("hello-feature-catalog-v1");
          void import("./gateway-hello-feature-catalog.ts").then(
            ({ GatewayHelloFeatureCatalog }) => {
              this.helloFeatureCatalog ??= new GatewayHelloFeatureCatalog(this.pendingFeatures);
              this.pendingFeatures = undefined;
            },
            () => {
              this.helloFeatureCatalog = false;
              this.pendingFeatures = undefined;
            },
          );
        }
        if (this.deviceTokenRetry === "pending" && plan.selectedAuth.authDeviceToken) {
          this.deviceTokenRetry = "spent";
        }
        return plan;
      },
      buildConnectParams: (plan) => plan.params,
      onConnectPlanError: (error) => {
        if (this.opts.nativeConnectAuth) {
          this.localConnectError =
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
            stop: !this.localConnectError.retryable,
          };
        }
        return { closeCode: CONNECT_FAILED_CLOSE_CODE, closeReason: "connect failed" };
      },
      onConnectHello: (hello, { plan }) => this.handleConnectHello(hello, plan),
      onHello: (hello) => this.opts.onHello?.(hello),
      onConnectFailure: (error, context) => this.handleConnectFailure(error, context.plan),
      resolveClose: (context) =>
        resolveBrowserGatewayClose(
          context,
          this.localConnectError,
          this.pairingFailure,
          this.deviceTokenRetry === "pending",
        ),
      onClose: (context, decision) => {
        this.retireHello(context.generation + 1);
        const error = decision.pendingError;
        if (decision.notify) {
          const info = {
            code: context.code,
            reason: context.reason,
            error: error instanceof GatewayRequestError ? toGatewayErrorInfo(error) : undefined,
            willRetry: decision.retry,
          };
          // Known failures must reach the UI before a retry can retire the liveness probe.
          if (
            decision.retry &&
            !context.socketOpened &&
            context.code === BROWSER_WEBSOCKET_CLOSE_CODE &&
            !context.reason &&
            !info.error
          ) {
            const probe = new AbortController();
            this.reachabilityProbe = probe;
            const timeout = setTimeout(() => probe.abort(), 1_000);
            void probeGatewayReachability(this.opts.url, probe.signal)
              .then((reachability) => {
                clearTimeout(timeout);
                // A new socket or explicit stop retires this failed upgrade's evidence.
                if (this.reachabilityProbe === probe) {
                  this.reachabilityProbe = null;
                  const result = probe.signal.aborted ? "unavailable" : reachability;
                  if (result === "access-denied") {
                    reportBrowserAccessDenied();
                  }
                  this.opts.onClose?.({ ...info, ...(result === "live" ? { busy: true } : {}) });
                }
              })
              .catch((callbackError: unknown) =>
                console.error("[gateway] close handler error:", callbackError),
              );
          } else {
            this.opts.onClose?.(info);
          }
        }
      },
      onReconnectScheduled: (delayMs) => this.opts.onReconnectScheduled?.(delayMs),
      onSocketFactoryError: (error) => {
        this.retirePendingOwner();
        this.retireConnectDispatch();
        if (this.deviceTokenRetry === "pending") {
          this.deviceTokenRetry = "spent";
        }
        notifyBrowserWebSocketError(error, this.opts);
      },
      onEvent: (event) => {
        if (this.pendingOwner) {
          return;
        }
        if (this.pendingPairing) {
          this.handlePairingResolution(event);
          return;
        }
        this.chatEvents.dispatch(event, this.opts.onEvent);
      },
      onGap: (info) => this.opts.onGap?.(info),
      onActivity: () => {
        this.clearInboundSilenceProbe();
        this.lastInboundActivityAtMs = Date.now();
        this.firstUnansweredRequestAtMs = null;
      },
      onRequestTiming: (timing) => this.opts.onRequestTiming?.(timing),
      onTiming: ({ phase }) => {
        if (phase === "request-sent") {
          this.connectDispatch.resolve(true);
        }
      },
      onCallbackError: (label, error) => console.error(`[gateway] ${label} handler error:`, error),
      handshake: { mode: "require-challenge", timeoutMs: DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS },
      reconnect: { initialMs: 800, multiplier: 1.7, maxMs: 15_000 },
      nowMs: () => performance.now(),
    });
  }

  /** Warm the transport without authenticating before the application owns it. */
  static preconnect(url: string) {
    const client = new GatewayBrowserClient({ url });
    if (client.remoteIngress) {
      return undefined;
    }
    const pending = Promise.withResolvers<void>();
    client.pendingOwner = pending;
    client.start();
    return {
      client,
      adopt(options: GatewayBrowserClientOptions): GatewayBrowserClient | null {
        if (client.pendingOwner !== pending || options.url !== url) {
          client.stop();
          return null;
        }
        client.opts = options;
        client.pendingOwner = undefined;
        pending.resolve();
        return client;
      },
    };
  }

  get instanceId(): string | undefined {
    return this.opts.instanceId;
  }

  get gatewayUrl(): string {
    return this.opts.url;
  }

  start() {
    this.client.start();
  }

  stop() {
    this.retirePendingOwner();
    this.retireHello(this.recovery.generation + 1);
    this.reachabilityProbe?.abort();
    this.reachabilityProbe = null;
    this.client.stop();
    this.cancelScopeUpgrade();
    this.deviceTokenRetry = undefined;
  }

  private retireHello(generation: number) {
    this.retireConnectDispatch();
    this.catalogRetryAbort?.abort();
    this.catalogRetryAbort = undefined;
    this.pendingPairing = null;
    this.connectionHello = null;
    this.chatEvents.clear();
    this.recovery = { ...this.recovery, generation, resolved: false };
    this.clearInboundActivity();
    this.scopeUpgradeBinding = null;
  }

  private retirePendingOwner() {
    const pending = this.pendingOwner;
    this.pendingOwner = undefined;
    pending?.resolve();
  }

  get connected() {
    return this.client.connected;
  }

  private retireConnectDispatch() {
    this.connectDispatch.resolve(false);
    this.connectDispatch = Promise.withResolvers<boolean>();
  }

  /** One connection's dispatch receipt; replacement retires pending read pipelines. */
  get connectSent(): Promise<boolean> {
    return this.connectDispatch.promise;
  }

  /** Cached views can mount during the first handshake's network wait. */
  get initialConnectSent(): Promise<void> {
    return this.initialConnectDispatch;
  }

  get auth() {
    return this.connectionHello?.auth ?? null;
  }

  get hello() {
    return this.connectionHello;
  }

  get needsWakeReconnect() {
    // Replacing an in-flight upgrade drops it before a busy Gateway can answer.
    if (
      this.pendingPairing ||
      this.pairingFailure ||
      this.startupRetryPending ||
      this.client.opening
    ) {
      return false;
    }
    return (
      !this.client.connected ||
      (this.lastInboundActivityAtMs !== null &&
        this.maxInboundSilenceMs !== null &&
        Date.now() - this.lastInboundActivityAtMs >= this.maxInboundSilenceMs)
    );
  }

  /** Fresh HTTP evidence may retire a lost upgrade, never an opened or admitted socket. */
  get needsReachabilityReconnect(): boolean {
    if (this.pendingPairing || this.pairingFailure || this.startupRetryPending) {
      return false;
    }
    return this.client.opening
      ? Date.now() - this.openingStartedAtMs >= STALE_OPENING_MS
      : !this.client.connected;
  }

  /** Changes before a stopped or replaced connection can deliver stale auth work. */
  get connectionGeneration(): number {
    return this.recovery.generation;
  }

  get recoveryScope() {
    return this.recovery.value;
  }

  private offlineStorageRetired = false;

  get offlineRecoveryRetired(): boolean {
    return this.offlineStorageRetired;
  }

  get offlineRecoveryScope(): string | undefined {
    return this.opts.offlineRecoveryScope;
  }

  retireOfflineRecoveryScope(): void {
    this.opts.offlineRecoveryScope = undefined;
    this.offlineStorageRetired = true;
  }

  get recoveryScopeReady() {
    return this.recovery.resolved;
  }

  get scopeUpgradeReady() {
    return this.connected && this.scopeUpgradeBinding !== null;
  }

  private handleConnectHello(hello: GatewayHelloOk, plan: ConnectPlan) {
    const catalog = this.helloFeatureCatalog;
    const features = hello.features;
    if (catalog && !catalog.disabled) {
      catalog.accept(hello, plan.params.caps);
    } else if (features?.catalogUnchanged) {
      if (plan.params.caps?.includes("hello-feature-catalog-v1")) {
        this.helloFeatureCatalog = false;
        throw new Error("unknown hello feature catalog revision");
      }
      this.localConnectError = new GatewayRequestError({
        code: "INVALID_REQUEST",
        message: "Unsolicited compact hello",
      });
      throw this.localConnectError;
    } else if (catalog === undefined) {
      this.pendingFeatures = features?.catalogRevision ? structuredClone(features) : undefined;
    }
    this.connectionHello = hello;
    // Publish this connection's identity before listeners can capture recovery intent.
    // A legacy hello must not retain its predecessor while its digest is pending.
    this.recovery.value = hello.auth?.recoveryScope ?? "";
    // Replace retained identity before consumers can act on a different account.
    this.opts.offlineRecoveryScope = hello.auth?.recoveryScope;
    this.offlineStorageRetired = false;
    this.initializeInboundActivity(hello.policy?.tickIntervalMs);
    this.deviceTokenRetry = undefined;
    this.opts.bootstrapToken = undefined;
    this.opts.bootstrapProfile = undefined;
    const { auth } = hello;
    const binding = (this.scopeUpgradeBinding =
      !this.remoteIngress && plan.deviceIdentity
        ? {
            clientId: plan.params.client.id,
            deviceId: plan.deviceIdentity.deviceId,
            role: plan.params.role ?? CONTROL_UI_OPERATOR_ROLE,
          }
        : null);
    if (binding && auth?.deviceToken) {
      const role = auth.role ?? binding.role;
      const scopes =
        (role === binding.role && auth.deviceToken === plan.selectedAuth.storedToken
          ? plan.selectedAuth.storedScopes
          : undefined) ??
        auth.scopes ??
        [];
      storeDeviceAuthToken({
        deviceId: binding.deviceId,
        gatewayUrl: this.opts.url,
        role,
        token: auth.deviceToken,
        scopes,
      });
      if (auth.method === "bootstrap-token") {
        // The handoff pairs the device; publish readiness only on its durable connection.
        this.opts.token = undefined;
        this.opts.password = undefined;
        this.stop();
        this.start();
        return;
      }
    }
    void this.resolveRecoveryScope(hello, plan);
  }

  private async resolveRecoveryScope(hello: GatewayHelloOk, plan: ConnectPlan) {
    const serverScope = hello.auth?.recoveryScope;
    const legacyScope = await deriveLegacyV4RecoveryScope(
      this.remoteIngress
        ? undefined
        : (hello.auth?.deviceToken ?? plan.params.auth?.deviceToken ?? plan.params.auth?.token),
    );
    const migrateRecoveryScope =
      serverScope &&
      hello.auth?.recoveryMigrationAllowed === true &&
      legacyScope &&
      listSessionPlacementRecoveryStorageKeys(this.opts.url, legacyScope).length > 0
        ? (await import("../lib/sessions/session-placement-recovery-migration.runtime.ts")).default
        : undefined;
    if (plan.generation !== this.recovery.generation || !this.client.connected) {
      return;
    }
    migrateRecoveryScope?.(this.opts.url, legacyScope, serverScope!);
    this.recovery.value = serverScope ?? legacyScope;
    this.recovery.resolved = true;
    this.opts.offlineRecoveryScope = this.recovery.value || undefined;
    this.opts.onRecoveryScopeChange?.();
  }

  private initializeInboundActivity(tickIntervalMs: number | undefined): void {
    this.maxInboundSilenceMs = resolveMaxInboundSilenceMs(tickIntervalMs);
    this.lastInboundActivityAtMs = Date.now();
    this.firstUnansweredRequestAtMs = null;
    this.inboundSilenceTimer = setInterval(
      () => this.checkInboundSilence(),
      INBOUND_SILENCE_CHECK_INTERVAL_MS,
    );
  }

  /** Probes a silent socket, or on wake an admitted one at once; any inbound frame keeps it. */
  checkInboundSilence(wake?: boolean): void {
    const lastActivityAtMs = this.lastInboundActivityAtMs;
    if (!this.connected || lastActivityAtMs === null || this.maxInboundSilenceMs === null) {
      return;
    }
    // Hidden tabs rely on page activation recovery, not throttled probe deadlines.
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      this.clearInboundSilenceProbe();
      return;
    }
    const now = Date.now();
    if (this.pendingPairing) {
      // Only a Gateway advertising ticks can distinguish waiting from a lost socket.
      if (now - lastActivityAtMs >= this.maxInboundSilenceMs) {
        this.clearInboundActivity();
        this.forceReconnect("pairing heartbeat timeout");
      }
      return;
    }
    const probe = this.inboundSilenceProbe;
    if (probe && lastActivityAtMs === probe.activityAtMs) {
      // Repeated wakes keep a running probe's deadline. A page suspended mid-probe
      // wakes with an expired one and gets a fresh deadline.
      if (now < probe.deadlineMs) {
        return;
      }
      if (!wake) {
        this.clearInboundActivity();
        // resolveBrowserGatewayClose replaces a socket closed with this reason at once.
        this.forceReconnect("inbound silence probe timeout");
        return;
      }
    }
    this.clearInboundSilenceProbe();
    if (
      !wake &&
      now - lastActivityAtMs < this.maxInboundSilenceMs &&
      (this.firstUnansweredRequestAtMs === null ||
        now - this.firstUnansweredRequestAtMs < UNANSWERED_REQUEST_SILENCE_MS)
    ) {
      return;
    }
    const abort = new AbortController();
    this.inboundSilenceProbe = {
      activityAtMs: lastActivityAtMs,
      deadlineMs: now + INBOUND_SILENCE_PROBE_TIMEOUT_MS,
      abort,
    };
    // Health is scope-independent; avoid active integration probes. Any inbound
    // frame, including an error response, proves liveness.
    void this.client
      .request(
        "health",
        { probe: false },
        { timeoutMs: INBOUND_SILENCE_PROBE_TIMEOUT_MS, signal: abort.signal },
      )
      // The timeout is the probe deadline; the once-a-second check would add up to a second.
      .catch(() => this.checkInboundSilence());
  }

  private clearInboundSilenceProbe(): void {
    const probe = this.inboundSilenceProbe;
    this.inboundSilenceProbe = null;
    probe?.abort.abort();
  }

  private clearInboundActivity(): void {
    if (this.inboundSilenceTimer !== null) {
      clearInterval(this.inboundSilenceTimer);
      this.inboundSilenceTimer = null;
    }
    this.clearInboundSilenceProbe();
    this.lastInboundActivityAtMs = null;
    this.firstUnansweredRequestAtMs = null;
    this.maxInboundSilenceMs = null;
  }

  private handleConnectFailure(err: GatewayProtocolRequestError, plan: ConnectPlan) {
    if (err === this.localConnectError) {
      return { closeCode: CONNECT_FAILED_CLOSE_CODE, closeReason: err.message, stop: true };
    }
    const error = err instanceof GatewayRequestError ? err : undefined;
    const pairing = readPairingConnectErrorDetails(error?.details);
    if (
      error &&
      pairing?.waitForResolution &&
      pairing.requestId &&
      pairing.deviceId &&
      pairing.deviceId === plan.deviceIdentity?.deviceId
    ) {
      this.pendingPairing = { requestId: pairing.requestId, deviceId: pairing.deviceId };
      if (pairing.tickIntervalMs !== undefined) {
        this.initializeInboundActivity(pairing.tickIntervalMs);
      }
      this.opts.onClose?.({
        code: CONNECT_FAILED_CLOSE_CODE,
        reason: "pairing approval pending",
        error: toGatewayErrorInfo(error),
        willRetry: true,
      });
      return {
        closeCode: CONNECT_FAILED_CLOSE_CODE,
        closeReason: "pairing approval pending",
        keepOpen: true,
      };
    }
    const connectErrorCode = resolveGatewayErrorDetailCode(error);
    if (
      shouldRetryGatewayWithDeviceToken({
        retryBudgetUsed: this.deviceTokenRetry !== undefined,
        currentDeviceToken: plan.selectedAuth.authDeviceToken,
        explicitToken: plan.explicitGatewayToken,
        storedToken: plan.selectedAuth.storedToken,
        trustedEndpoint: Boolean(plan.deviceIdentity) && isTrustedRetryEndpoint(this.opts.url),
        errorDetails: error?.details,
      })
    ) {
      this.deviceTokenRetry = "pending";
    }
    if (
      plan.selectedAuth.usingStoredDeviceToken &&
      plan.deviceIdentity &&
      (connectErrorCode === ConnectErrorDetailCodes.AUTH_DEVICE_TOKEN_MISMATCH ||
        connectErrorCode === ConnectErrorDetailCodes.AUTH_DEVICE_TOKEN_STALE ||
        connectErrorCode === ConnectErrorDetailCodes.AUTH_DEVICE_TOKEN_LEGACY)
    ) {
      clearDeviceAuthToken({
        deviceId: plan.deviceIdentity.deviceId,
        gatewayUrl: this.opts.url,
        role: plan.params.role ?? CONTROL_UI_OPERATOR_ROLE,
      });
    }
    const startupRetryAfterMs = resolveGatewayStartupRetryAfterMs(err);
    if (startupRetryAfterMs !== null) {
      this.startupRetryPending = true;
      return {
        closeCode: STARTUP_RETRY_CLOSE_CODE,
        closeReason: "gateway starting",
        // Startup overrides bypass transport backoff; spread tabs without retrying before the hint.
        reconnectDelayMs: Math.ceil(startupRetryAfterMs * (1 + Math.random() * 0.2)),
      };
    }
    return { closeCode: CONNECT_FAILED_CLOSE_CODE, closeReason: "connect failed" };
  }

  private handlePairingResolution(event: EventFrame): void {
    if (event.event !== "device.pair.resolved" || !this.pendingPairing) {
      return;
    }
    const payload = event.payload;
    if (
      !isRecord(payload) ||
      payload.requestId !== this.pendingPairing.requestId ||
      payload.deviceId !== this.pendingPairing.deviceId
    ) {
      return;
    }
    const decision = payload.decision;
    if (decision !== "approved" && decision !== "rejected" && decision !== "expired") {
      return;
    }
    if (decision === "rejected" || decision === "expired") {
      this.pairingFailure = new GatewayRequestError({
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
          ...this.pendingPairing,
          pauseReconnect: true,
        },
      });
    }
    this.client.closeSocket(CONNECT_FAILED_CLOSE_CODE, `pairing ${decision}`);
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: GatewayProtocolRequestOptions,
  ): Promise<T> {
    const requestOptions: GatewayProtocolRequestOptions = {
      ...options,
      onSent: (requestId) => {
        this.firstUnansweredRequestAtMs ??= Date.now();
        options?.onSent?.(requestId);
      },
    };
    const request =
      method === "talk.catalog"
        ? requestTalkCatalog<T>(
            (retryOptions) => this.chatEvents.request<T>(this.client, method, params, retryOptions),
            (this.catalogRetryAbort ??= new AbortController()).signal,
            requestOptions,
          )
        : this.chatEvents.request<T>(this.client, method, params, requestOptions);
    return trackForegroundActivity(request);
  }

  async requestScopeUpgrade(options: { onPending?: (requestId: string) => void } = {}) {
    const binding = this.scopeUpgradeBinding;
    if (!this.connected || !binding) {
      throw new Error("scope upgrade requires a connected browser device");
    }
    const runtime = await this.loadScopeUpgradeRuntime();
    return runtime.requestScopeUpgrade({
      binding,
      scopes: CONTROL_UI_OPERATOR_SCOPES,
      onPending: options.onPending,
    });
  }

  cancelScopeUpgrade(): void {
    void this.scopeUpgradeRuntime
      ?.then((runtime) => runtime.cancelScopeUpgrade())
      .catch(() => undefined);
  }

  private loadScopeUpgradeRuntime(): Promise<GatewayScopeUpgrade> {
    return (this.scopeUpgradeRuntime ??= import("./gateway-scope-upgrade.runtime.ts")
      .then(({ createGatewayScopeUpgradeRuntime }) =>
        createGatewayScopeUpgradeRuntime({
          gatewayUrl: this.opts.url,
          request: (method, params, options) => this.request(method, params, options),
          reconnect: () => this.forceReconnect("scope upgrade approved"),
        }),
      )
      .catch((error: unknown) => {
        this.scopeUpgradeRuntime = null;
        throw error;
      }));
  }

  addEventListener(listener: GatewayEventListener): () => void {
    return this.client.addEventListener((event) => this.chatEvents.dispatch(event, listener));
  }

  /** Drops a stale socket; the shared reconnect supervisor owns recovery. */
  forceReconnect(reason: string): void {
    this.client.closeSocket(4000, reason);
  }
}
