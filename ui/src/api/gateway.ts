import {
  ConnectErrorDetailCodes,
  DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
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
import { GATEWAY_CLIENT_CAPS } from "@openclaw/gateway-protocol/client-info";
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
  selectBrowserGatewayConnectAuth,
  CONTROL_UI_OPERATOR_ROLE,
  type ConnectPlan,
  type GatewayBrowserClientOptions,
  type GatewayEventListener,
  type GatewayHelloOk,
} from "./gateway-connect-plan.ts";
import { createGatewayConnectionTrace } from "./gateway-connection-trace.ts";
import { resolveMaxInboundSilenceMs } from "./gateway-heartbeat-policy.ts";
import { GatewayHelloFeatureCatalog } from "./gateway-hello-feature-catalog.ts";
import { recordGatewayRecovery } from "./gateway-recovery-trace.ts";
import {
  readSlowCompressionHint,
  recordSlowCompressionSample,
} from "./gateway-slow-compression.ts";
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
// The browser reports complete messages, not progress through an inbound frame.
const MIN_PROBE_WINDOW_MS = 15_000;
const MAX_PROBE_WINDOW_MS = 25_000;
const SECOND_PROBE_WINDOW_MS = 30_000;
const BULK_READS = new Set([
  "sessions.list",
  "sessions.describe",
  "chat.history",
  "sessions.messages.subscribe",
]);
const INBOUND_SILENCE_PROBE_WINDOWS = 2;
const STALE_OPENING_MS = 30_000;

export class GatewayBrowserClient {
  private readonly client: GatewayProtocolClient<ConnectPlan>;
  private pendingOwner: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  private connectDispatch = Promise.withResolvers<boolean>();
  private readonly initialConnectDispatch = this.connectDispatch.promise.then(() => undefined);
  private readonly chatEvents = new GatewayChatEvents((reason) => this.forceReconnect(reason));
  private scopeUpgradeRuntime: Promise<GatewayScopeUpgrade> | null = null;
  private socketStartedAtMs: number | null = null;
  private modelCatalogReleaseNegotiated = false;
  private readonly helloFeatureCatalog = new GatewayHelloFeatureCatalog();
  private connectionHello: GatewayHelloOk | null = null;
  private lastInboundActivityAtMs: number | null = null;
  private firstUnansweredRequestAtMs: number | null = null;
  private maxInboundSilenceMs: number | null = null;
  private inboundSilenceTimer: ReturnType<typeof setInterval> | null = null;
  private visibleSinceMs = -Infinity;
  private readonly recordVisibilityChange = () => {
    this.visibleSinceMs = document.visibilityState === "visible" ? performance.now() : Infinity;
  };
  private resolvingFrame?: { bytes: number; intervalMs: number };
  private probeWindowMs = MIN_PROBE_WINDOW_MS;
  private slowSubscriptionPath = false;
  private hasSubscriptionPathSample = false;
  private inboundSilenceProbe: {
    released: ReturnType<typeof Promise.withResolvers<void>>;
    window: number;
    deadlineMs: number;
    abort: AbortController;
  } | null = null;
  private pendingDeviceTokenRetry = false;
  private deviceTokenRetryBudgetUsed = false;
  private readonly remoteIngress = isRemoteControlUiIngress();
  private nativeAuthAbort: AbortController | null = null;
  private nativeAuthError: GatewayRequestError | null = null;
  // Close/stop advances this generation before another socket can make stale hello work look active.
  private recovery = { value: "", resolved: false, generation: 0 };
  private scopeUpgradeBinding: ScopeUpgradeBinding | null = null;
  private reachabilityProbe: AbortController | null = null;
  private pendingPairing: { requestId: string; deviceId: string } | null = null;
  private pairingFailure: GatewayRequestError | null = null;
  private catalogRetryAbort = new AbortController();
  private connectionTrace?: ReturnType<typeof createGatewayConnectionTrace>;
  private localCloseInitiator?: string;
  private openingStartedAtMs = 0;
  private startupRetryPending = false;

  readonly pipelineStartupHistory: boolean;

  constructor(private opts: GatewayBrowserClientOptions) {
    this.pipelineStartupHistory =
      readSlowCompressionHint(opts.url, Date.now()) ||
      (typeof location !== "undefined" &&
        new URLSearchParams(location.search).get("startupHistoryPipeline") === "1");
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
      pipelineStartupHistory: this.pipelineStartupHistory,
      // A slow browser link can take longer to receive hello after server admission.
      connectHelloTimeoutMs: 60_000,
      createSocket: (handlers) => {
        recordGatewayRecovery("attempt");
        this.hasSubscriptionPathSample = false;
        this.slowSubscriptionPath = false;
        this.openingStartedAtMs = Date.now();
        this.socketStartedAtMs = this.openingStartedAtMs;
        this.startupRetryPending = false;
        this.opts.onConnecting?.();
        this.catalogRetryAbort.abort();
        this.catalogRetryAbort = new AbortController();
        this.connectionHello = null;
        this.pendingPairing = null;
        this.pairingFailure = null;
        this.reachabilityProbe?.abort();
        this.reachabilityProbe = null;
        this.chatEvents.clear();
        let previousFrame = performance.now();
        const trace = createGatewayConnectionTrace();
        this.connectionTrace = trace;
        trace?.("create");
        return createBrowserGatewaySocket(
          this.opts.url,
          {
            ...handlers,
            message: (data) => {
              const now = performance.now();
              this.resolvingFrame =
                data.length >= 4096
                  ? {
                      bytes: new TextEncoder().encode(data).length,
                      intervalMs: now - previousFrame,
                    }
                  : undefined;
              previousFrame = now;
              try {
                handlers.message(data);
              } finally {
                this.resolvingFrame = undefined;
              }
            },
          },
          trace &&
            ((code, reason, openingTimeout) => {
              trace?.(
                "local-close",
                openingTimeout
                  ? "open-timeout"
                  : (this.localCloseInitiator ??
                      (reason === "connect challenge timeout"
                        ? "challenge-timeout"
                        : reason === "connect timeout"
                          ? "hello-timeout"
                          : "protocol")),
                code,
                reason,
              );
            }),
          readSlowCompressionHint(this.opts.url, Date.now()),
        );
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
        this.buildConnectPlan(nonce, challengeTs, generation, serverCapabilities, assertCurrent),
      buildConnectParams: (plan) => plan.params,
      onConnectPlanError: (error) => {
        if (this.opts.nativeConnectAuth) {
          this.nativeAuthError =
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
            stop: !this.nativeAuthError.retryable,
          };
        }
        return { closeCode: CONNECT_FAILED_CLOSE_CODE, closeReason: "connect failed" };
      },
      onConnectHello: (hello, context) => this.handleConnectHello(hello, context.plan),
      onHello: (hello) => this.opts.onHello?.(hello),
      onConnectFailure: (error, context) => this.handleConnectFailure(error, context.plan),
      resolveClose: (context) =>
        resolveBrowserGatewayClose(
          context,
          this.nativeAuthError,
          this.pairingFailure,
          this.pendingDeviceTokenRetry,
        ),
      onClose: (context, decision) => {
        recordGatewayRecovery(decision.retry ? "waiting-reconnect" : "close", {
          code: context.code,
        });
        if (context.code === 4000) {
          const now = Date.now();
          const safeReason =
            [
              "inbound silence probe timeout",
              "event sequence gap",
              "chat stream baseline missing",
              "session row baseline missing",
              "scope upgrade approved",
              "early Gateway handoff retired",
              "terminal open watchdog timeout",
              "terminal replay failed",
              "Talk detach close failed",
            ].find((reason) => reason === context.reason) ?? "other";
          console.info(
            `gateway client reconnect reason=${safeReason} socketAgeMs=${this.socketStartedAtMs === null ? "n/a" : now - this.socketStartedAtMs} lastInboundMs=${this.lastInboundActivityAtMs === null ? "n/a" : now - this.lastInboundActivityAtMs}`,
          );
        }
        this.socketStartedAtMs = null;
        this.retireConnectDispatch();
        this.catalogRetryAbort.abort();
        this.connectionHello = null;
        this.nativeAuthAbort?.abort();
        this.chatEvents.clear();
        this.recovery = { ...this.recovery, generation: context.generation + 1, resolved: false };
        this.clearInboundActivity();
        this.scopeUpgradeBinding = null;
        const error = decision.pendingError;
        this.pendingPairing = null;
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
      onReconnectScheduled: (delayMs) => {
        recordGatewayRecovery("retry-scheduled", { delayMs });
        this.opts.onReconnectScheduled?.(delayMs);
      },
      onSocketFactoryError: (error) => {
        this.retirePendingOwner();
        this.retireConnectDispatch();
        this.pendingDeviceTokenRetry = false;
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
        this.clearInboundSilenceProbe(true);
        this.lastInboundActivityAtMs = Date.now();
        this.firstUnansweredRequestAtMs = null;
      },
      onRequestTiming: (timing) => {
        const frame = this.resolvingFrame;
        // Completion timing belongs to this response, not an unsolicited event.
        const bulkSampleMs = frame ? Math.min(timing.durationMs, frame.intervalMs) : 0;
        const slowBulk = frame && bulkSampleMs > (frame.bytes * 1000) / 16384;
        const healthSampleMs = timing.method === "health" && timing.ok ? timing.durationMs : 0;
        if (timing.ok && (healthSampleMs > 0 || (frame && BULK_READS.has(timing.method)))) {
          this.hasSubscriptionPathSample = true;
        }
        if (slowBulk || healthSampleMs > 3_000) {
          this.slowSubscriptionPath = true;
        }
        // Only wire responses on a continuously visible page inform the next socket.
        // Keep fast clearing on the original health/bulk samples; unrelated fast RPC
        // bursts must not undo a slow sample just before reload.
        const roundTripMs = timing.roundTripMs;
        if (
          roundTripMs !== undefined &&
          typeof document !== "undefined" &&
          document.visibilityState === "visible" &&
          timing.endedAtMs - roundTripMs >= this.visibleSinceMs
        ) {
          const slow = roundTripMs > 3_000 || (timing.ok && Boolean(slowBulk));
          if (
            slow ||
            (timing.ok && (healthSampleMs > 0 || (frame && BULK_READS.has(timing.method))))
          ) {
            recordSlowCompressionSample(this.opts.url, slow, Date.now());
          }
        }
        // Retain the slowest qualifying exchange on this socket, with loss recovery margin.
        const sampleMs = Math.max(healthSampleMs, slowBulk ? bulkSampleMs : 0);
        this.probeWindowMs = Math.min(
          MAX_PROBE_WINDOW_MS,
          Math.max(this.probeWindowMs, Math.ceil(3 * sampleMs)),
        );
        this.opts.onRequestTiming?.(timing);
      },
      onTiming: ({ phase }) => {
        if (
          phase === "socket-open" ||
          phase === "challenge" ||
          phase === "request-sent" ||
          phase === "hello"
        ) {
          this.connectionTrace?.(phase);
        }
        if (phase === "socket-open") {
          recordGatewayRecovery("upgrade");
        }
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

  get livenessProbePending(): boolean {
    return this.inboundSilenceProbe !== null;
  }

  get gatewayUrl(): string {
    return this.opts.url;
  }

  start() {
    if (typeof document !== "undefined") {
      this.recordVisibilityChange();
      document.addEventListener?.("visibilitychange", this.recordVisibilityChange);
    }
    this.client.start();
  }

  stop(initiator = "client-stop") {
    if (typeof document !== "undefined") {
      document.removeEventListener?.("visibilitychange", this.recordVisibilityChange);
    }
    this.retirePendingOwner();
    this.retireConnectDispatch();
    this.catalogRetryAbort.abort();
    this.connectionHello = null;
    this.nativeAuthAbort?.abort();
    this.reachabilityProbe?.abort();
    this.reachabilityProbe = null;
    this.chatEvents.clear();
    this.clearInboundActivity();
    this.recovery = { ...this.recovery, generation: this.recovery.generation + 1, resolved: false };
    this.localCloseInitiator = initiator;
    try {
      this.client.stop();
    } finally {
      this.localCloseInitiator = undefined;
    }
    this.cancelScopeUpgrade();
    this.scopeUpgradeBinding = null;
    this.pendingDeviceTokenRetry = false;
    this.deviceTokenRetryBudgetUsed = false;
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

  get defersModelCatalog() {
    return this.connectionHello !== null && this.modelCatalogReleaseNegotiated;
  }

  get hello() {
    return this.connectionHello;
  }

  get openingBudgetRemainingMs(): number {
    return this.client.opening && this.openingStartedAtMs !== null
      ? Math.max(0, STALE_OPENING_MS - (Date.now() - this.openingStartedAtMs))
      : 0;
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
    return !this.client.connected;
  }

  get needsOverdueRetry(): boolean {
    return this.socketStartedAtMs === null && this.needsWakeReconnect;
  }

  /** Fresh HTTP evidence may retire a lost upgrade, never an opened or admitted socket. */
  get needsReachabilityReconnect(): boolean {
    if (this.pendingPairing || this.pairingFailure || this.startupRetryPending) {
      return false;
    }
    return this.client.opening ? this.openingBudgetRemainingMs === 0 : !this.client.connected;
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

  private async buildConnectPlan(
    connectNonce: string | null,
    connectChallengeTs: number | null | undefined,
    generation: number,
    serverCapabilities: readonly string[],
    assertCurrent: () => void,
  ): Promise<ConnectPlan> {
    const pending = this.pendingOwner;
    if (pending) {
      await pending.promise;
      // A timeout may have replaced this socket while its owner was loading.
      assertCurrent();
    }
    this.nativeAuthError = null;
    this.recovery = { ...this.recovery, generation, resolved: false };
    this.nativeAuthAbort?.abort();
    this.nativeAuthAbort = new AbortController();
    const plan = await buildBrowserGatewayConnectPlan({
      opts: this.opts,
      connectNonce,
      connectChallengeTs,
      generation,
      serverCapabilities,
      nativeSignal: this.nativeAuthAbort.signal,
      selectAuth: (input) =>
        selectBrowserGatewayConnectAuth(
          this.opts,
          input,
          this.remoteIngress,
          this.pendingDeviceTokenRetry,
        ),
    });
    if (this.pendingDeviceTokenRetry && plan.selectedAuth.authDeviceToken) {
      this.pendingDeviceTokenRetry = false;
    }
    plan.params.caps = this.helloFeatureCatalog.offer(plan.params.caps);
    // Proof-only toggle; do not change the default browser handshake.
    try {
      if (globalThis.localStorage?.getItem("openclaw.proof.slimHello") === "1") {
        plan.params.caps.push(GATEWAY_CLIENT_CAPS.SLIM_HELLO);
      }
    } catch {
      // Storage can be disabled; keep the legacy handshake.
    }
    return plan;
  }

  private handleConnectHello(hello: GatewayHelloOk, plan: ConnectPlan) {
    this.helloFeatureCatalog.accept(hello, plan.params.caps);
    this.connectionHello = hello;
    this.modelCatalogReleaseNegotiated =
      plan.params.caps?.includes(GATEWAY_CLIENT_CAPS.MODEL_CATALOG_RELEASE) === true;
    // Publish this connection's identity before listeners can capture recovery intent.
    // A legacy hello must not retain its predecessor while its digest is pending.
    this.recovery.value = hello.auth?.recoveryScope ?? "";
    // Replace retained identity before consumers can act on a different account.
    this.opts.offlineRecoveryScope = hello.auth?.recoveryScope;
    this.offlineStorageRetired = false;
    this.initializeInboundActivity(hello.policy?.tickIntervalMs);
    this.pendingDeviceTokenRetry = false;
    this.deviceTokenRetryBudgetUsed = false;
    this.opts.bootstrapToken = undefined;
    this.opts.bootstrapProfile = undefined;
    this.scopeUpgradeBinding =
      !this.remoteIngress && plan.deviceIdentity
        ? {
            clientId: plan.params.client.id,
            deviceId: plan.deviceIdentity.deviceId,
            role: plan.params.role ?? CONTROL_UI_OPERATOR_ROLE,
          }
        : null;
    if (!this.remoteIngress && hello?.auth?.deviceToken && plan.deviceIdentity) {
      const role = hello.auth.role ?? plan.params.role ?? CONTROL_UI_OPERATOR_ROLE;
      const scopes =
        role === plan.params.role && hello.auth.deviceToken === plan.selectedAuth.storedToken
          ? (plan.selectedAuth.storedScopes ?? hello.auth.scopes ?? [])
          : (hello.auth.scopes ?? []);
      storeDeviceAuthToken({
        deviceId: plan.deviceIdentity.deviceId,
        gatewayUrl: this.opts.url,
        role,
        token: hello.auth.deviceToken,
        scopes,
      });
      if (hello.auth.method === "bootstrap-token") {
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
        : (hello.auth?.deviceToken ??
            plan.selectedAuth.authDeviceToken ??
            plan.selectedAuth.resolvedDeviceToken ??
            plan.selectedAuth.authToken),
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
    let window = 1;
    if (probe) {
      // Repeated wakes keep a running probe's deadline. A page suspended mid-probe
      // wakes with an expired one and gets a fresh deadline.
      if (now < probe.deadlineMs) {
        return;
      }
      if (!wake && probe.window >= INBOUND_SILENCE_PROBE_WINDOWS) {
        // resolveBrowserGatewayClose replaces a socket closed with this reason at once.
        this.forceReconnect("inbound silence probe timeout");
        return;
      }
      if (!wake) {
        window = probe.window + 1;
      }
    }
    this.clearInboundSilenceProbe();
    if (
      !wake &&
      !probe &&
      now - lastActivityAtMs < this.maxInboundSilenceMs &&
      (this.firstUnansweredRequestAtMs === null ||
        now - this.firstUnansweredRequestAtMs < UNANSWERED_REQUEST_SILENCE_MS)
    ) {
      return;
    }
    const abort = new AbortController();
    // The first probe can be lost entirely; the second gets a full recovery window
    // even when there was no response to sample.
    const timeoutMs = window === 1 ? this.probeWindowMs : SECOND_PROBE_WINDOW_MS;
    const nextProbe = {
      released: Promise.withResolvers<void>(),
      window,
      deadlineMs: now + timeoutMs,
      abort,
    };
    this.inboundSilenceProbe = nextProbe;
    // Health is scope-independent; avoid active integration probes. Any inbound
    // frame, including an error response, proves liveness.
    void this.client
      .request("health", { probe: false, livenessOnly: true }, { timeoutMs, signal: abort.signal })
      // The timeout is the probe deadline; the once-a-second check would add up to a second.
      .catch(() => {
        if (this.inboundSilenceProbe === nextProbe) {
          this.checkInboundSilence();
        }
      });
  }

  private clearInboundSilenceProbe(receivingFrame = false): void {
    const probe = this.inboundSilenceProbe;
    this.inboundSilenceProbe = null;
    if (!probe) {
      return;
    }
    if (receivingFrame) {
      // Activity fires before response dispatch. Let a matching health reply
      // finish timing synchronously before aborting any outstanding probe.
      queueMicrotask(() => probe.abort.abort());
    } else {
      probe.abort.abort();
    }
    probe.released.resolve();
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
    const pairing = readPairingConnectErrorDetails(err.details);
    if (
      err instanceof GatewayRequestError &&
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
        retryBudgetUsed: this.deviceTokenRetryBudgetUsed,
        currentDeviceToken: plan.selectedAuth.authDeviceToken,
        explicitToken: plan.explicitGatewayToken,
        storedToken: plan.selectedAuth.storedToken,
        trustedEndpoint: Boolean(plan.deviceIdentity) && isTrustedRetryEndpoint(this.opts.url),
        errorDetails: err instanceof GatewayRequestError ? err.details : undefined,
      })
    ) {
      this.pendingDeviceTokenRetry = true;
      this.deviceTokenRetryBudgetUsed = true;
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

  get hasSlowReadPath(): boolean {
    return this.slowSubscriptionPath;
  }

  private readonly talkReads = new Map<string, Promise<unknown>>();

  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: GatewayProtocolRequestOptions,
  ): Promise<T> {
    if (this.inboundSilenceProbe && BULK_READS.has(method)) {
      const generation = this.connectionGeneration;
      // Already-issued responses cannot be overtaken on the ordered WebSocket.
      // Hold only new reads; never queue a mutation behind a liveness probe.
      return this.inboundSilenceProbe.released.promise.then(() => {
        options?.signal?.throwIfAborted();
        if (generation !== this.connectionGeneration || !this.connected) {
          throw new Error("Connection retired before bulk read");
        }
        return this.request<T>(method, params, options);
      });
    }
    const key =
      !options && (method === "talk.catalog" || method === "talk.config")
        ? JSON.stringify([this.connectionGeneration, method, params ?? {}])
        : undefined;
    const pending = key === undefined ? undefined : this.talkReads.get(key);
    if (pending) {
      return pending as Promise<T>;
    }
    const requestOptions: GatewayProtocolRequestOptions = {
      ...options,
      ...(method === "sessions.messages.subscribe" &&
      params &&
      typeof params === "object" &&
      "initialHistory" in params &&
      params.initialHistory &&
      options?.timeoutMs === DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS
        ? {
            timeoutMs:
              this.connectionHello && this.hasSubscriptionPathSample && !this.slowSubscriptionPath
                ? 30_000
                : 90_000,
          }
        : {}),
      onSent: (requestId) => {
        this.firstUnansweredRequestAtMs ??= Date.now();
        options?.onSent?.(requestId);
      },
    };
    const request =
      method === "talk.catalog"
        ? requestTalkCatalog<T>(
            (retryOptions) => this.chatEvents.request<T>(this.client, method, params, retryOptions),
            this.catalogRetryAbort.signal,
            requestOptions,
          )
        : this.chatEvents.request<T>(this.client, method, params, requestOptions);
    if (key !== undefined) {
      const tracked = trackForegroundActivity(request).finally(() => this.talkReads.delete(key));
      this.talkReads.set(key, tracked);
      return tracked;
    }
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
    this.localCloseInitiator =
      reason === "inbound silence probe timeout" ? "probe" : "client-reconnect";
    try {
      this.client.closeSocket(4000, reason);
    } finally {
      this.localCloseInitiator = undefined;
    }
  }
}
