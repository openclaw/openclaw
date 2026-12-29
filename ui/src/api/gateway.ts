import {
  ConnectErrorDetailCodes,
  DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
  GATEWAY_CLIENT_NAMES,
  GatewayProtocolClient,
  GatewayProtocolRequestError,
  isGatewayProtocolResponseError,
  LONG_OPERATION_RECEIPTS,
  type GatewayProtocolRequestOptions,
  type EventFrame,
  shouldRetryGatewayWithDeviceToken,
  resolveGatewayStartupRetryAfterMs,
  resolveSafeTimeoutDelayMs,
  readMissingScopeErrorDetails,
  readPairingConnectErrorDetails,
} from "@openclaw/gateway-client/browser";
import type {
  GatewayScopeUpgrade,
  ScopeUpgradeBinding,
} from "@openclaw/gateway-client/scope-upgrade";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayPendingRequestOptions } from "../../../packages/gateway-client/src/pending-request.ts";
import {
  FIRST_REPLY_TIMEOUT_MS,
  isLongOperationRequest,
} from "../../../packages/gateway-protocol/src/long-operation-receipts.ts";
import {
  CONTROL_UI_HANDSHAKE_TIMEOUT_MS,
  CONTROL_UI_OPERATOR_SCOPES,
  CONTROL_UI_ROLE_REFRESH_CAP,
  SESSION_REPLY_PARTS,
} from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { resolveBootRecordAuth } from "../app/boot-record.ts";
import { reportBrowserAccessDenied } from "../app/browser-http.ts";
import { trackForegroundActivity } from "../app/foreground-activity.ts";
import { NativeGatewayAuthUnavailableError } from "../app/native-gateway-auth-contract.ts";
import { isNativeMobileHost } from "../app/native-web-chrome.ts";
import { isRemoteControlUiIngress } from "../app/remote-ingress.ts";
import { formatConnectionErrorSummary } from "../lib/connection-error.ts";
import { clearDeviceAuthToken, storeDeviceAuthToken } from "../lib/nodes/index.ts";
import { listen } from "../lib/reactive/listener.ts";
import { listSessionPlacementRecoveryStorageKeys } from "../lib/sessions/session-placement-recovery-storage-scope.ts";
import {
  configuredUiTimeoutMs,
  resolveUiRequestTimeoutMs,
  resolveUiTimeoutMs,
} from "../lib/ui-timeouts.ts";
import { generateUUID } from "../lib/uuid.ts";
import {
  createBrowserGatewaySocket,
  SessionReplyParts,
  startGatewayProbe,
} from "./gateway-browser-socket.ts";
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
  browserGatewayClientName,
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
const HISTORY_PROBE_WINDOW_MS = 15_000;
const UNANSWERED_REQUEST_SILENCE_MS = 5_000;
const INBOUND_SILENCE_PROBE_TIMEOUT_MS = 10_000;
const WAKE_REPLY_GRACE_MS = 500;
const WAKE_DIAL_TIMEOUT_MS = 1_500;
const SLEEP_LOSES_REQUESTS_MS = 15_000;
const STALE_OPENING_MS = 8_000;
const RECONNECT_INITIAL_MS = 800;

const REPEATABLE_REQUESTS = new Set([
  "agent.identity.get",
  "agents.list",
  "artifacts.list",
  "board.get",
  "chat.history",
  "chat.metadata",
  "chat.startup",
  "controlUi.sessionPullRequests.subscribe",
  "cron.list",
  "exec.approval.list",
  "health",
  "mentions.list",
  "models.list",
  "openclaw.approval.list",
  "plugin.approval.list",
  "plugins.controlUi.list",
  "presence.activity",
  "progressCard.get",
  "question.list",
  "session.discussion.info",
  "session.reactions.list",
  "session.typing",
  "sessions.catalog.list",
  "sessions.describe",
  "sessions.github.options",
  "sessions.groups.list",
  "sessions.list",
  "sessions.messages.subscribe",
  "sessions.messages.unsubscribe",
  "sessions.processes.list",
  "sessions.subscribe",
  "sessions.viewers.set",
  "system.info",
  "talk.catalog",
  "talk.config",
  "update.status",
  "users.prefs.get",
  "users.self",
]);

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, resolveSafeTimeoutDelayMs(ms, { minMs: 0 }));
  });

async function opensFreshSocket(url: string, signal: AbortSignal): Promise<boolean> {
  const opened = Promise.withResolvers<boolean>();
  const fail = () => opened.resolve(false);
  const timeoutMs = resolveUiTimeoutMs("ui.gateway.wake-dial", WAKE_DIAL_TIMEOUT_MS);
  const timeout = setTimeout(fail, timeoutMs);
  const stopListening = listen(signal, "abort", fail);
  let socket: ReturnType<typeof createBrowserGatewaySocket> | undefined;
  try {
    socket = createBrowserGatewaySocket(
      url,
      {
        open: () => {},
        message: () => opened.resolve(true),
        error: fail,
        close: fail,
      },
      timeoutMs,
    );
    return await opened.promise;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    stopListening();
    socket?.close(1000, "wake check");
  }
}

function watchTime() {
  return { wall: Date.now(), monotonic: Math.floor(performance.now()) };
}

type WatchTime = ReturnType<typeof watchTime>;
type PendingReply = WatchTime & {
  timer?: ReturnType<typeof setTimeout>;
  historyDeadline?: number;
};

function elapsedMs(start: WatchTime, now = watchTime()) {
  return Math.max(now.wall - start.wall, now.monotonic - start.monotonic);
}

type SilenceProbe = {
  started: WatchTime;
  confirmAfterMs: number | null;
  expiresAfterMs: number;
  sent: Map<string, WatchTime>;
  abort: AbortController;
};

export class GatewayBrowserClient {
  readonly #client: GatewayProtocolClient<ConnectPlan>;
  readonly #controlUiHandshake: boolean;
  #pendingOwner: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  #connectDispatch = Promise.withResolvers<boolean>();
  readonly #initialConnectDispatch = this.#connectDispatch.promise.then(() => undefined);
  readonly #chatEvents = new GatewayChatEvents((reason) => this.forceReconnect(reason));
  #scopeUpgradeRuntime: Promise<GatewayScopeUpgrade> | null = null;
  #helloFeatureCatalog?: GatewayHelloFeatureCatalog | false;
  #pendingFeatures?: GatewayHelloOk["features"];
  #connectionHello: GatewayHelloOk | null = null;
  #replyParts?: SessionReplyParts;
  #lastInboundActivityAt = watchTime();
  #silenceCheckedAt = this.#lastInboundActivityAt;
  #silentSendAt: WatchTime | null = null;
  readonly #unrepeatable = new Set<Promise<unknown>>();
  readonly #awaitingReply = new Map<string, PendingReply>();
  #lastProbeRoundTripMs = 0;
  #maxInboundSilenceMs: number | null = null;
  #inboundSilenceTimer?: ReturnType<typeof setInterval>;
  #inboundSilenceProbe: SilenceProbe | null = null;
  #deviceTokenRetry: "pending" | "spent" | undefined;
  #roleRefreshScopes?: string[];
  readonly #remoteIngress = isRemoteControlUiIngress();
  #localConnectError: GatewayRequestError | null = null;
  // Close/stop advances this generation before another socket can make stale hello work look active.
  #recovery = { value: "", resolved: false, generation: 0 };
  #scopeUpgradeBinding: ScopeUpgradeBinding | null = null;
  #reachabilityProbe: ReturnType<typeof startGatewayProbe> | null = null;
  #retrying = false;
  #pendingPairing: { requestId: string; deviceId: string } | null = null;
  #pairingFailure: GatewayRequestError | null = null;
  #catalogRetryAbort?: AbortController;
  #openingStartedAt = watchTime();
  #staleOpeningMs = STALE_OPENING_MS;
  #gatewayRetryPending = false;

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
    this.#controlUiHandshake =
      !opts.nativeConnectAuth && opts.clientName === GATEWAY_CLIENT_NAMES.CONTROL_UI;
    const defaultHandshakeMs = this.#controlUiHandshake
      ? CONTROL_UI_HANDSHAKE_TIMEOUT_MS
      : DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS;
    let handshakeMs = defaultHandshakeMs;
    this.#client = new GatewayProtocolClient<ConnectPlan>({
      createSocket: (handlers) => {
        const configuredHandshakeMs = configuredUiTimeoutMs("ui.gateway.handshake");
        handshakeMs = configuredHandshakeMs ?? defaultHandshakeMs;
        this.#staleOpeningMs = configuredHandshakeMs ?? STALE_OPENING_MS;
        this.#openingStartedAt = watchTime();
        this.#gatewayRetryPending = false;
        this.#opts.onConnecting?.();
        this.#pairingFailure = null;
        this.#reachabilityProbe?.abort();
        this.#reachabilityProbe = null;
        const webchat = (this.#opts.mode ?? "webchat") === "webchat";
        if (!this.#controlUiHandshake || !webchat || isNativeMobileHost()) {
          return createBrowserGatewaySocket(this.#opts.url, handlers, handshakeMs);
        }
        const parts = new SessionReplyParts();
        this.#replyParts = parts;
        const message = (raw: string) => {
          if (parts !== this.#replyParts) {
            return;
          }
          const frame = parts.receive(raw);
          if (frame === false) {
            this.#lastInboundActivityAt = this.#silentSendAt = watchTime();
            this.#clearInboundSilenceProbe();
          } else if (frame !== undefined) {
            handlers.message(frame);
          }
        };
        return createBrowserGatewaySocket(this.#opts.url, { ...handlers, message }, handshakeMs);
      },
      createRequestId: generateUUID,
      createRequestError: (error) => new GatewayRequestError(error),
      buildConnectPlan: async (context) => {
        const pending = this.#pendingOwner;
        if (pending) {
          await pending.promise;
          // A timeout may have replaced this socket while its owner was loading.
          context.assertCurrent();
        }
        this.#localConnectError = null;
        this.#recovery = { ...this.#recovery, generation: context.generation, resolved: false };
        const roleRefreshScopes = this.#roleRefreshScopes;
        this.#roleRefreshScopes = undefined;
        const plan = await buildBrowserGatewayConnectPlan({
          roleRefreshScopes,
          opts: this.#opts,
          ...context,
          remoteIngress: this.#remoteIngress,
          pendingDeviceTokenRetry: this.#deviceTokenRetry === "pending",
        });
        if (this.#replyParts && plan.params.client.mode === "webchat") {
          (plan.params.caps ??= []).push(SESSION_REPLY_PARTS);
        }
        if (this.#helloFeatureCatalog) {
          plan.params.caps = this.#helloFeatureCatalog.offer(plan.params.caps);
        } else if (this.#helloFeatureCatalog !== false) {
          (plan.params.caps ??= []).push("hello-feature-catalog-v1");
          void import("./gateway-hello-feature-catalog.ts").then(
            ({ GatewayHelloFeatureCatalog }) => {
              this.#helloFeatureCatalog ??= new GatewayHelloFeatureCatalog(this.#pendingFeatures);
              this.#pendingFeatures = undefined;
            },
            () => {
              this.#helloFeatureCatalog = false;
              this.#pendingFeatures = undefined;
            },
          );
        }
        if (this.#deviceTokenRetry === "pending" && plan.selectedAuth.authDeviceToken) {
          this.#deviceTokenRetry = "spent";
        }
        return plan;
      },
      buildConnectParams: ({ params }) => {
        const { authMethod: method, credential } = this.#opts.offlineRecoveryAuth ?? {};
        const { token, deviceToken } = params.auth ?? {};
        this.#credentialMatches =
          Boolean(credential) &&
          !(token && deviceToken) &&
          credential === resolveBootRecordAuth({ method, deviceToken }, token)?.credential;
        return params;
      },
      onConnectPlanError: (error) => {
        if (this.#opts.nativeConnectAuth) {
          this.#localConnectError =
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
            stop: !this.#localConnectError.retryable,
          };
        }
        return { closeCode: CONNECT_FAILED_CLOSE_CODE, closeReason: "connect failed" };
      },
      onConnectHello: (hello, { plan }) => this.#handleConnectHello(hello, plan),
      onHello: (hello) => this.#opts.onHello?.(hello),
      onConnectFailure: (error, context) => this.#handleConnectFailure(error, context.plan),
      resolveClose: (context) =>
        resolveBrowserGatewayClose(
          context,
          this.#localConnectError,
          this.#pairingFailure,
          this.#deviceTokenRetry === "pending",
        ),
      onClose: (context, decision) => {
        this.#retireConnection(context.generation + 1);
        const error = decision.pendingError;
        // The client owns this pause even when boot delivered the close before
        // the page subscribed. A new socket releases it before hello arrives.
        this.#gatewayRetryPending ||=
          decision.retry &&
          error instanceof GatewayRequestError &&
          resolveGatewayErrorDetailCode(error) === ConnectErrorDetailCodes.OPERATOR_ACCESS_DENIED;
        if (decision.notify && !this.#roleRefreshScopes) {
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
            const probe = startGatewayProbe(
              this.gatewayUrl,
              resolveUiTimeoutMs("ui.gateway.reachability-probe", 1_000),
            );
            this.#reachabilityProbe = probe;
            void probe.result
              .then((result) => {
                if (this.#reachabilityProbe === probe) {
                  this.#reachabilityProbe = null;
                  if (result === "access-denied") {
                    reportBrowserAccessDenied();
                  }
                  this.#opts.onClose?.(result === "live" ? { ...info, busy: true } : info);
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
      onReconnectScheduled: (delayMs) => {
        this.#retrying = true;
        this.#opts.onReconnectScheduled?.(delayMs);
      },
      onSocketFactoryError: (error) => {
        this.#retirePendingOwner();
        this.#retireConnectDispatch();
        if (this.#deviceTokenRetry === "pending") {
          this.#deviceTokenRetry = "spent";
        }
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
        this.#lastInboundActivityAt = watchTime();
        this.#silentSendAt = null;
        this.#clearInboundSilenceProbe(responseId);
        if (responseId !== undefined) {
          this.#retireReplyDeadline(responseId);
        }
      },
      onRequestTiming: (timing) => {
        this.#replyParts?.retire(timing.id);
        this.#opts.onRequestTiming?.(timing);
      },
      traceRequest: traceGatewayRequest,
      onTiming: ({ phase }) => {
        if (phase === "request-sent") {
          this.#connectDispatch.resolve(true);
        }
      },
      onCallbackError: (label, error) => console.error(`[gateway] ${label} handler error:`, error),
      handshake: {
        mode: "require-challenge",
        get timeoutMs() {
          return handshakeMs;
        },
      },
      get connectTimeoutMs() {
        return handshakeMs;
      },
      reconnect: { initialMs: RECONNECT_INITIAL_MS, multiplier: 1.7, maxMs: 15_000 },
      nowMs: () => performance.now(),
    });
  }

  static preconnect(url: string) {
    const client = new GatewayBrowserClient({ url, clientName: GATEWAY_CLIENT_NAMES.CONTROL_UI });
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
          !client.matchesTransport(options) ||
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

  matchesTransport(options: GatewayBrowserClientOptions): boolean {
    return (
      options.url === this.#opts.url &&
      options.nativeConnectAuth === this.#opts.nativeConnectAuth &&
      browserGatewayClientName(options) === browserGatewayClientName(this.#opts)
    );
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
    this.#roleRefreshScopes = undefined;
    this.#deviceTokenRetry = undefined;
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

  get awaitingControlUiUpgrade() {
    return this.#controlUiHandshake && !this.#retrying && this.#client.opening;
  }

  get gatewayRetryPending() {
    return this.#gatewayRetryPending;
  }

  get needsWakeReconnect() {
    if (
      this.#pendingPairing ||
      this.#pairingFailure ||
      this.#gatewayRetryPending ||
      this.#client.opening
    ) {
      return false;
    }
    return (
      !this.#client.connected ||
      (this.#maxInboundSilenceMs !== null &&
        elapsedMs(this.#lastInboundActivityAt) >= this.#maxInboundSilenceMs)
    );
  }

  get needsReachabilityReconnect(): boolean {
    if (
      this.#reachabilityProbe ||
      this.#pendingPairing ||
      this.#pairingFailure ||
      this.#gatewayRetryPending
    ) {
      return false;
    }
    return this.#client.opening
      ? !this.#retrying && elapsedMs(this.#openingStartedAt) >= this.#staleOpeningMs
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

  inheritReconnectState(previous: GatewayBrowserClient) {
    this.#helloFeatureCatalog = previous.#helloFeatureCatalog;
    if (this.offlineRecoveryScope) {
      this.#opts.offlineRecoveryAuth = previous.#opts.offlineRecoveryAuth;
    }
  }

  #credentialMatches = false;

  get canPipelineHistory() {
    return !this.offlineRecoveryScope || this.#credentialMatches;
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

  #handleConnectHello(hello: GatewayHelloOk, plan: ConnectPlan) {
    const catalog = this.#helloFeatureCatalog;
    const features = hello.features;
    if (catalog && !catalog.disabled) {
      catalog.accept(hello, plan.params.caps);
    } else if (features?.catalogUnchanged) {
      if (plan.params.caps?.includes("hello-feature-catalog-v1")) {
        this.#helloFeatureCatalog = false;
        throw new Error("unknown hello feature catalog revision");
      }
      this.#localConnectError = new GatewayRequestError({
        code: "INVALID_REQUEST",
        message: "Unsolicited compact hello",
      });
      throw this.#localConnectError;
    } else if (catalog === undefined) {
      this.#pendingFeatures = features?.catalogRevision ? structuredClone(features) : undefined;
    }
    this.#connectionHello = hello;
    if (this.#replyParts) {
      this.#replyParts.confirmed =
        hello.features?.capabilities?.includes(SESSION_REPLY_PARTS) === true;
    }
    this.#recovery.value = hello.auth?.recoveryScope ?? "";
    this.#opts.offlineRecoveryScope = hello.auth?.recoveryScope;
    this.#opts.offlineRecoveryAuth = resolveBootRecordAuth(hello.auth, plan.explicitGatewayToken);
    this.#offlineStorageRetired = false;
    this.#initializeInboundActivity(hello.policy?.tickIntervalMs);
    this.#deviceTokenRetry = undefined;
    this.#opts.bootstrapToken = undefined;
    this.#opts.bootstrapProfile = undefined;
    const { auth } = hello;
    const binding = (this.#scopeUpgradeBinding =
      !this.#remoteIngress && plan.deviceIdentity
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
        gatewayUrl: this.#opts.url,
        role,
        token: auth.deviceToken,
        scopes,
      });
      if (auth.method === "bootstrap-token") {
        // The handoff pairs the device; publish readiness only on its durable connection.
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
        : (hello.auth?.deviceToken ?? plan.params.auth?.deviceToken ?? plan.params.auth?.token),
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
    this.#lastInboundActivityAt = watchTime();
    this.#silenceCheckedAt = this.#lastInboundActivityAt;
    this.#inboundSilenceTimer = setInterval(() => {
      this.checkInboundSilence(
        elapsedMs(this.#silenceCheckedAt) > 3 * INBOUND_SILENCE_CHECK_INTERVAL_MS,
      );
      this.#silenceCheckedAt = watchTime();
    }, INBOUND_SILENCE_CHECK_INTERVAL_MS);
  }

  #retireReplyDeadline(id: string): void {
    clearTimeout(this.#awaitingReply.get(id)?.timer);
    this.#awaitingReply.delete(id);
  }

  checkInboundSilence(wake?: boolean): void {
    if (!this.connected || this.#maxInboundSilenceMs === null) {
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      this.#clearInboundSilenceProbe();
      return;
    }
    const now = watchTime();
    if (this.#pendingPairing) {
      if (elapsedMs(this.#lastInboundActivityAt, now) >= this.#maxInboundSilenceMs) {
        this.forceReconnect("pairing heartbeat timeout");
      }
      return;
    }
    let history: string[] | undefined;
    let timeoutMs = HISTORY_PROBE_WINDOW_MS;
    for (const [id, pending] of this.#awaitingReply) {
      if (pending.timer === undefined) {
        this.forceReconnect("gateway first reply timeout");
        return;
      }
      if (pending.historyDeadline !== undefined) {
        const remaining = pending.historyDeadline - now.monotonic;
        if (remaining > 0 && remaining <= HISTORY_PROBE_WINDOW_MS) {
          pending.historyDeadline = undefined;
          timeoutMs = Math.min(timeoutMs, remaining);
          (history ??= []).push(id);
        }
      }
    }
    if (history) {
      const hello = this.#connectionHello;
      void this.#client.request("health.ping", undefined, { timeoutMs }).then(
        () => {
          if (hello === this.#connectionHello) {
            for (const id of history) {
              this.#retireReplyDeadline(id);
            }
          }
        },
        (error: unknown) => this.#handlePingError(hello, error),
      );
    }
    let probe = this.#inboundSilenceProbe;
    if (probe && elapsedMs(probe.started, now) >= probe.expiresAfterMs) {
      if (!wake) {
        this.forceReconnect("inbound silence probe timeout");
        return;
      }
      this.#clearInboundSilenceProbe();
      probe = null;
    }
    if (probe) {
      if (probe.confirmAfterMs === null || elapsedMs(probe.started, now) < probe.confirmAfterMs) {
        return;
      }
      probe.confirmAfterMs = null;
    } else {
      if (
        !wake &&
        elapsedMs(this.#lastInboundActivityAt, now) < this.#maxInboundSilenceMs &&
        (this.#silentSendAt === null ||
          elapsedMs(this.#silentSendAt, now) < UNANSWERED_REQUEST_SILENCE_MS)
      ) {
        return;
      }
      const probeMs = Math.max(
        INBOUND_SILENCE_PROBE_TIMEOUT_MS,
        Math.min(this.#maxInboundSilenceMs, 3 * this.#lastProbeRoundTripMs),
      );
      const expiresAfterMs = resolveUiTimeoutMs(
        "ui.gateway.silence-probe",
        resolveSafeTimeoutDelayMs(probeMs + Math.ceil(probeMs / 2)),
      );
      const confirmAfterMs = Math.ceil(expiresAfterMs / 3);
      probe = {
        started: now,
        confirmAfterMs,
        expiresAfterMs,
        sent: new Map(),
        abort: new AbortController(),
      };
      this.#inboundSilenceProbe = probe;
      const oldestRequest = this.#awaitingReply.values().next().value;
      if (
        wake &&
        (!oldestRequest ||
          elapsedMs(oldestRequest, now) < INBOUND_SILENCE_CHECK_INTERVAL_MS ||
          elapsedMs(this.#silenceCheckedAt, now) >= SLEEP_LOSES_REQUESTS_MS)
      ) {
        void this.#replaceSilentSocket(probe);
      }
    }
    const hello = this.#connectionHello;
    void this.#client
      .request("health.ping", undefined, {
        timeoutMs: probe.expiresAfterMs - elapsedMs(probe.started, now),
        signal: probe.abort.signal,
        onSent: (id) => probe.sent.set(id, now),
      })
      .catch((error: unknown) => this.#handlePingError(hello, error, probe));
  }

  #handlePingError(hello: GatewayHelloOk | null, error: unknown, probe?: SilenceProbe): void {
    if (
      hello === this.#connectionHello &&
      isGatewayProtocolResponseError(error) &&
      ((error.gatewayCode === "INVALID_REQUEST" &&
        error.message === "unknown method: health.ping") ||
        (error.gatewayCode === "FORBIDDEN" &&
          readMissingScopeErrorDetails(error.details)?.missingScope === "operator.admin"))
    ) {
      this.stop();
      const mismatch = new GatewayRequestError({
        code: error.gatewayCode,
        message: error.message,
        details: { code: ConnectErrorDetailCodes.PROTOCOL_MISMATCH },
      });
      this.#opts.onClose?.({
        code: CONNECT_FAILED_CLOSE_CODE,
        reason: "protocol mismatch",
        error: toGatewayErrorInfo(mismatch),
        willRetry: false,
      });
      return;
    }
    if (this.#inboundSilenceProbe === probe) {
      this.checkInboundSilence();
    }
  }

  #mayReplaceEarly(probe: SilenceProbe): boolean {
    return this.#inboundSilenceProbe === probe && this.#unrepeatable.size === 0;
  }

  async #replaceSilentSocket(probe: SilenceProbe): Promise<void> {
    await pause(Math.max(WAKE_REPLY_GRACE_MS, 2 * this.#lastProbeRoundTripMs));
    while (this.#mayReplaceEarly(probe)) {
      const started = watchTime();
      const reachable = await opensFreshSocket(this.gatewayUrl, probe.abort.signal);
      const waiting = watchTime();
      const graceMs = reachable
        ? Math.max(
            WAKE_REPLY_GRACE_MS,
            2 * elapsedMs(started, waiting),
            3 * this.#lastProbeRoundTripMs,
          )
        : WAKE_REPLY_GRACE_MS;
      await pause(graceMs);
      if (
        reachable &&
        this.#mayReplaceEarly(probe) &&
        elapsedMs(waiting) < graceMs + INBOUND_SILENCE_CHECK_INTERVAL_MS
      ) {
        this.forceReconnect("inbound silence probe timeout");
      }
    }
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
    const now = this.#lastInboundActivityAt;
    if (elapsedMs(probe.started, now) <= probe.expiresAfterMs) {
      this.#lastProbeRoundTripMs = elapsedMs(sent, now);
    }
    queueMicrotask(() => probe.abort.abort());
  }

  #retireConnection(generation: number): void {
    this.#retrying = false;
    this.#retireConnectDispatch();
    this.#catalogRetryAbort?.abort();
    this.#catalogRetryAbort = undefined;
    this.#pendingPairing = null;
    this.#replyParts?.dispose();
    this.#replyParts = undefined;
    this.#connectionHello = null;
    this.#chatEvents.clear();
    this.#recovery = { ...this.#recovery, generation, resolved: false };
    this.#scopeUpgradeBinding = null;
    clearInterval(this.#inboundSilenceTimer);
    this.#inboundSilenceTimer = undefined;
    this.#clearInboundSilenceProbe();
    this.#silentSendAt = null;
    for (const pending of this.#awaitingReply.values()) {
      clearTimeout(pending.timer);
    }
    this.#awaitingReply.clear();
    this.#lastProbeRoundTripMs = 0;
    this.#maxInboundSilenceMs = null;
  }

  #handleConnectFailure(err: GatewayProtocolRequestError, plan: ConnectPlan) {
    if (err === this.#localConnectError) {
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
      this.#pendingPairing = { requestId: pairing.requestId, deviceId: pairing.deviceId };
      if (pairing.tickIntervalMs !== undefined) {
        this.#initializeInboundActivity(pairing.tickIntervalMs);
      }
      this.#opts.onClose?.({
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
        retryBudgetUsed: this.#deviceTokenRetry !== undefined,
        currentDeviceToken: plan.selectedAuth.authDeviceToken,
        explicitToken: plan.explicitGatewayToken,
        storedToken: plan.selectedAuth.storedToken,
        trustedEndpoint: Boolean(plan.deviceIdentity) && isTrustedRetryEndpoint(this.#opts.url),
        errorDetails: error?.details,
      })
    ) {
      this.#deviceTokenRetry = "pending";
    }
    if (
      connectErrorCode === ConnectErrorDetailCodes.AUTH_DEVICE_TOKEN_STALE &&
      error?.retryable &&
      plan.params.caps?.includes(CONTROL_UI_ROLE_REFRESH_CAP) &&
      isRecord(error.details) &&
      Array.isArray(error.details.approvedScopes) &&
      error.details.approvedScopes.every((scope) => typeof scope === "string")
    ) {
      this.#roleRefreshScopes = error.details.approvedScopes;
      return {
        closeCode: CONNECT_FAILED_CLOSE_CODE,
        closeReason: "operator role changed",
        reconnectDelayMs: 0,
      };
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
        gatewayUrl: this.#opts.url,
        role: plan.params.role ?? CONTROL_UI_OPERATOR_ROLE,
      });
    }
    const startupRetryAfterMs = resolveGatewayStartupRetryAfterMs(err);
    if (startupRetryAfterMs !== null) {
      this.#gatewayRetryPending = true;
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
    options?: GatewayPendingRequestOptions & {
      detachedCommand?: true;
      background?: true;
      resentOnReconnect?: true;
    },
  ): Promise<T> {
    const longOperation = isLongOperationRequest(method, params);
    const presenceReport =
      method === "presence.activity" ||
      method === "sessions.observer.visibility" ||
      method === "sessions.viewers.set";
    const browserHistory =
      method === "chat.history" &&
      this.#controlUiHandshake &&
      !isNativeMobileHost() &&
      !options?.background;
    const talkCatalog =
      method === "talk.catalog" ? resolveUiRequestTimeoutMs("ui.talk.catalog", 10_000) : undefined;
    const firstReplyMs = resolveUiTimeoutMs("ui.gateway.first-reply", FIRST_REPLY_TIMEOUT_MS);
    const discussionTitleMs =
      method === "session.discussion.open" ? configuredUiTimeoutMs("session-title") : undefined;
    let watchBudgetMs = options?.defaultTimeout ? undefined : options?.timeoutMs;
    if (watchBudgetMs === undefined) {
      if (presenceReport) {
        watchBudgetMs = Math.min(options?.timeoutMs ?? firstReplyMs, firstReplyMs);
      } else if (options?.detachedCommand && this.#supportsReceipts) {
        watchBudgetMs = firstReplyMs;
      } else if (talkCatalog) {
        watchBudgetMs = talkCatalog.defaultTimeout ? undefined : talkCatalog.timeoutMs;
      } else if (discussionTitleMs !== undefined) {
        watchBudgetMs = resolveSafeTimeoutDelayMs(discussionTitleMs + 10_000);
      } else if (
        (!options?.defaultTimeout && !longOperation) ||
        method === "sessions.messages.subscribe" ||
        method === "sessions.messages.unsubscribe"
      ) {
        watchBudgetMs = configuredUiTimeoutMs("ui.gateway.request");
      }
    }
    const timeoutMs =
      watchBudgetMs !== undefined ? watchBudgetMs : (talkCatalog?.timeoutMs ?? options?.timeoutMs);
    const watchMs = resolveSafeTimeoutDelayMs(watchBudgetMs ?? firstReplyMs, {
      minMs: firstReplyMs,
    });
    const requestOptions: GatewayProtocolRequestOptions = {
      ...options,
      timeoutMs:
        browserHistory && options?.signal && timeoutMs === undefined ? firstReplyMs : timeoutMs,
      expectFinal: longOperation || options?.expectFinal,
      onSent: (requestId) => {
        const now = watchTime();
        this.#silentSendAt ??= now;
        if (method === "sessions.messages.subscribe") {
          this.#replyParts?.track(requestId);
        }
        if (
          !presenceReport &&
          !options?.background &&
          ((!longOperation && !options?.detachedCommand) || this.#supportsReceipts)
        ) {
          clearTimeout(this.#awaitingReply.get(requestId)?.timer);
          const pending: PendingReply = now;
          pending.timer = setTimeout(() => {
            pending.timer = undefined;
            this.checkInboundSilence();
          }, watchMs);
          this.#awaitingReply.set(requestId, pending);
          const limit = requestOptions.timeoutMs;
          if (browserHistory && typeof limit === "number" && limit >= 0 && limit <= firstReplyMs) {
            pending.historyDeadline = now.monotonic + watchMs;
            if (watchMs <= HISTORY_PROBE_WINDOW_MS) {
              queueMicrotask(() => this.checkInboundSilence());
            }
          }
        }
        options?.onSent?.(requestId);
      },
    };
    const send = (budget: GatewayProtocolRequestOptions) =>
      this.#chatEvents.request<T>(this.#client, method, params, budget);
    const request = talkCatalog
      ? requestTalkCatalog(
          send,
          (this.#catalogRetryAbort ??= new AbortController()).signal,
          requestOptions,
        )
      : send(requestOptions);
    if (
      options?.detachedCommand ||
      !(options?.resentOnReconnect || REPEATABLE_REQUESTS.has(method))
    ) {
      const settle = () => this.#unrepeatable.delete(request);
      this.#unrepeatable.add(request);
      void request.then(settle, settle);
    }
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

  reconnectNow(reason: string): void {
    this.forceReconnect(reason);
    this.#client.resetReconnectBackoff(RECONNECT_INITIAL_MS);
    this.#retrying = false;
    this.#client.start();
  }
}
