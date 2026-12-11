import { randomUUID } from "node:crypto";
import type { ClientRequest, IncomingMessage } from "node:http";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
  type GatewayClientMode,
  type GatewayClientName,
} from "@openclaw/gateway-protocol/client-info";
import {
  ConnectErrorDetailCodes,
  readConnectErrorDetailCode,
  readGatewayOperatorAccessClose,
  readPairingConnectErrorDetails,
} from "@openclaw/gateway-protocol/connect-error-details";
import type { ConnectParams, EventFrame, HelloOk } from "@openclaw/gateway-protocol/frame-guards";
import { resolveGatewayStartupRetryAfterMs } from "@openclaw/gateway-protocol/startup-unavailable";
import {
  MIN_CLIENT_PROTOCOL_VERSION,
  MIN_NODE_PROTOCOL_VERSION,
  MIN_PROBE_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
} from "@openclaw/gateway-protocol/version";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createAbortError, raceWithTimeout } from "@openclaw/retry";
import {
  formatGatewayClientErrorForLog,
  isGatewayClientStoppedError,
  normalizeGatewayErrorText,
} from "./client-address-utils.js";
import {
  GatewayClientDeviceAuth,
  type DeviceAuthTokenRecord,
  type DeviceAuthTokenObservation,
  type MaybePromise,
} from "./client-device-auth.js";
import {
  resolveHostDeps,
  type DeviceIdentity,
  type GatewayClientHostDeps,
} from "./client-host-deps.js";
import { readUpgradeErrorBody } from "./client-upgrade-error.js";
import {
  buildGatewayConnectAuth,
  resolveGatewayConnectScopes,
  selectGatewayConnectAuth,
  shouldRetryGatewayWithDeviceToken,
} from "./connect-auth.js";
import { buildDeviceAuthPayloadV3 } from "./device-auth.js";
import { resolveModelCatalogConnect } from "./model-catalog-connect.js";
import {
  resolveNodeProtocolClientMetadata,
  shouldNegotiateLegacyNodeProtocol,
} from "./node-protocol.js";
import type { GatewayProtocolRequestTiming } from "./pending-request.js";
import {
  describeGatewayClientClose,
  type GatewayClientCloseInfo,
  type GatewayClientConnectionMetadata,
} from "./protocol-client-contract.js";
import {
  GatewayProtocolClient,
  type GatewayProtocolCloseContext,
  type GatewayProtocolRequestOptions,
  type GatewayProtocolSocket,
  type GatewayProtocolSocketHandlers,
} from "./protocol-client.js";
import { GatewayProtocolRequestError } from "./protocol-request.js";
import { shouldPauseGatewayReconnect } from "./reconnect-policy.js";
import {
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
  markGatewayConnectAssemblyError,
} from "./request-error.js";
import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  resolveConnectChallengeTimeoutMs,
  resolvePreauthHandshakeTimeoutMs,
  resolveSafeTimeoutDelayMs,
} from "./timeouts.js";
import { rawDataToString } from "./websocket-data.js";
import {
  GatewayWebSocketTransportConfigurationError,
  isGatewayLoopbackHost,
  resolveGatewayWebSocketTransport,
} from "./websocket-transport.js";
import { WebSocket, type GatewayWebSocketTargetOptions } from "./websocket.js";

export type { DeviceAuthTokenRecord } from "./client-device-auth.js";

export type { DeviceIdentity, GatewayClientHostDeps } from "./client-host-deps.js";

export type GatewayClientRequestOptions = GatewayProtocolRequestOptions;

type AssembledConnect = {
  params: ConnectParams;
  authApprovalRuntimeToken: string | undefined;
  authAgentRuntimeIdentityToken: string | undefined;
  resolvedDeviceToken: string | undefined;
  storedScopes: string[] | undefined;
  storedToken: string | undefined;
  usingStoredDeviceToken: boolean | undefined;
  persistenceFailed?: boolean;
};

const DEFAULT_GATEWAY_CLIENT_URL = "ws://127.0.0.1:18789";
const DEFAULT_CLIENT_VERSION = "0.0.0";
export type GatewayReconnectPausedInfo = {
  code: number;
  reason: string;
  detailCode: string | null;
};

export {
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
  isGatewayConnectAssemblyError,
} from "./request-error.js";
export { isGatewayProtocolResponseError } from "./protocol-request.js";

class GatewayClientTransportPolicyError extends GatewayWebSocketTransportConfigurationError {}

export type GatewayClientOptions = GatewayWebSocketTargetOptions &
  NonNullable<ConnectParams["auth"]> & {
    origin?: string;
    /** Already-resolved edge-proxy auth headers (identity-aware proxy in front of the Gateway). */
    edgeAuthHeaders?: Readonly<Record<string, string>>;
    connectChallengeTimeoutMs?: number;
    /**
     * Server-side pre-auth handshake budget. Config-derived local clients use
     * this to keep the connect-challenge watchdog aligned with the gateway.
     */
    preauthHandshakeTimeoutMs?: number;
    /** Synchronously revalidate the caller's live authority before transport writes. */
    assertConnectionCurrent?: () => void;
    tickWatchMinIntervalMs?: number;
    tickWatchTimeoutMs?: number;
    requestTimeoutMs?: number;
    /** Prefer one setup credential for the first successful device-auth exchange. */
    preferBootstrapToken?: boolean;
    instanceId?: string;
    clientName?: GatewayClientName;
    clientDisplayName?: string;
    clientVersion?: string;
    clientBuildId?: string;
    platform?: string;
    deviceFamily?: string;
    modelIdentifier?: string;
    mode?: GatewayClientMode;
    role?: string;
    scopes?: string[];
    /**
     * Called when the Gateway refuses a scope upgrade and reports the device's
     * approved scopes. Returned scopes replace the request for one immediate
     * reconnect instead of pausing; undefined keeps the refusal.
     */
    fitScopesToApprovedGrant?: (approvedScopes: string[]) => string[] | undefined;
    modelCatalog?: ConnectParams["modelCatalog"];
    caps?: string[];
    commands?: string[];
    computerUse?: ConnectParams["computerUse"];
    /** @deprecated Compatibility for the shipped v1 node-host connect envelope. */
    workerRuns?: ConnectParams["workerRuns"];
    permissions?: Record<string, boolean>;
    pathEnv?: string;
    env?: NodeJS.ProcessEnv;
    deviceIdentity?: DeviceIdentity | null;
    /** Explicit provider-owned hybrid identity proof. A failure never removes this profile. */
    hybridIdentityDeviceAuth?: (params: ConnectParams) => string | Promise<string>;
    hostDeps?: GatewayClientHostDeps;
    minProtocol?: number;
    maxProtocol?: number;
    onEvent?: (evt: EventFrame) => void;
    onHelloOk?: (hello: HelloOk) => void;
    onConnectError?: (err: Error) => void;
    onReconnectPaused?: (info: GatewayReconnectPausedInfo) => void;
    /** Report retryable startup closes for clients that present connection progress. */
    notifyOnStartupRetry?: boolean;
    onClose?: (code: number, reason: string, info?: GatewayClientCloseInfo) => void;
    onGap?: (info: { expected: number; received: number }) => void;
    onRequestTiming?: (timing: GatewayProtocolRequestTiming) => void;
  };

export type {
  GatewayClientCloseInfo,
  GatewayClientConnectionMetadata,
} from "./protocol-client-contract.js";

const FORCE_STOP_TERMINATE_GRACE_MS = 250;
const STOP_AND_WAIT_TIMEOUT_MS = 1_000;
const MAX_SUPPRESSED_TRANSIENT_PRE_HELLO_CLEAN_CLOSES = 1;

type PendingStop = {
  ws: WebSocket;
  promise: Promise<void>;
  resolve: () => void;
  terminateTimer?: NodeJS.Timeout;
};

export class GatewayClient {
  private readonly protocol: GatewayProtocolClient<AssembledConnect>;
  private ws: WebSocket | null = null;
  private opts: GatewayClientOptions;
  private deps: Required<GatewayClientHostDeps>;
  private stopped = false;
  private useLegacyNodeProtocolEnvelope = false;
  private nodeProtocolTransitionPending = false;
  private omitRejectedComputerUse = false;
  private pendingDeviceTokenRetry = false;
  private deviceTokenRetryBudgetUsed = false;
  private approvalRuntimeTokenCompatibilityDisabled = false;
  private approvalRuntimeTokenRetryBudgetUsed = false;
  private approvedGrantRetryPending = false;
  // Track last tick to detect silent stalls.
  private lastTick: number | null = null;
  private requestTimedOutSinceLastActivity = false;
  private tickIntervalMs = 30_000;
  private tickTimer: NodeJS.Timeout | null = null;
  private readonly requestTimeoutMs: number;
  private pendingStop: PendingStop | null = null;
  private readonly deviceAuth: GatewayClientDeviceAuth;
  private connectionStoredToken?: DeviceAuthTokenObservation & { generation: number };
  private transportValidated = false;
  private suppressedTransientPreHelloCleanCloses = 0;

  constructor(opts: GatewayClientOptions) {
    if (opts.hybridIdentityDeviceAuth && !opts.deviceIdentity) {
      throw new Error("hybrid identity requires an explicitly supplied existing device identity");
    }
    // Defaults keep the package inert until device identity support is used.
    this.deps = resolveHostDeps(opts.hostDeps);
    this.deviceAuth = new GatewayClientDeviceAuth(this.deps);
    this.opts = {
      ...opts,
      deviceIdentity:
        opts.deviceIdentity === null
          ? undefined
          : (opts.deviceIdentity ?? this.deps.loadOrCreateDeviceIdentity()),
    };
    this.requestTimeoutMs =
      typeof opts.requestTimeoutMs === "number" && Number.isFinite(opts.requestTimeoutMs)
        ? opts.requestTimeoutMs
        : DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS;
    const handshakeTimeoutOptions = {
      env: this.opts.env,
      configuredTimeoutMs: this.opts.preauthHandshakeTimeoutMs,
    };
    const handshakeTimeoutMs = resolvePreauthHandshakeTimeoutMs(handshakeTimeoutOptions);
    const connectChallengeTimeoutMs = resolveConnectChallengeTimeoutMs(
      this.opts.connectChallengeTimeoutMs,
      handshakeTimeoutOptions,
    );
    this.protocol = new GatewayProtocolClient<AssembledConnect>({
      createSocket: (handlers) => this.createSocket(handlers, handshakeTimeoutMs),
      createRequestId: randomUUID,
      createRequestError: (error) => new GatewayClientRequestError(error),
      createRequestTimeoutError: (method, timeoutMs, requestSent) => {
        this.requestTimedOutSinceLastActivity = true;
        return new GatewayClientRequestTimeoutError({ method, timeoutMs, requestSent });
      },
      createRequestAbortError: (method) =>
        createAbortError(`gateway request aborted for ${method}`),
      buildConnectPlan: ({ nonce, challengeTs, serverCapabilities, generation, ...authority }) => {
        if (!nonce) {
          throw new Error("gateway connect challenge missing nonce");
        }
        if (this.opts.deviceIdentity && challengeTs == null) {
          throw new Error("gateway connect challenge timestamp invalid");
        }
        const role = this.opts.role ?? "operator";
        const assemble = (storedAuth: DeviceAuthTokenRecord | null) => {
          authority.assertCurrent();
          const signedAtMs = challengeTs ?? Date.now();
          // Auth selection is intentionally centralized: retry decisions depend on
          // whether a token was explicit, cached, or compatibility-derived.
          const selectedAuth = selectGatewayConnectAuth({
            token: this.opts.token,
            bootstrapToken: this.opts.bootstrapToken,
            preferBootstrapToken: this.opts.preferBootstrapToken,
            deviceToken: this.opts.deviceToken,
            password: this.opts.password,
            approvalRuntimeToken: this.approvalRuntimeTokenCompatibilityDisabled
              ? undefined
              : this.opts.approvalRuntimeToken,
            agentRuntimeIdentityToken: this.opts.agentRuntimeIdentityToken,
            storedToken: storedAuth?.token,
            storedScopes: storedAuth?.scopes,
            pendingDeviceTokenRetry: this.pendingDeviceTokenRetry,
            trustedDeviceTokenRetry: this.isTrustedDeviceRetryEndpoint(),
          });
          const {
            authDeviceToken,
            authApprovalRuntimeToken,
            authAgentRuntimeIdentityToken,
            signatureToken,
            resolvedDeviceToken,
            storedToken,
            storedScopes,
            usingStoredDeviceToken,
          } = selectedAuth;

          if (this.pendingDeviceTokenRetry && authDeviceToken) {
            this.pendingDeviceTokenRetry = false;
          }

          const auth = buildGatewayConnectAuth(selectedAuth);
          const scopes = resolveGatewayConnectScopes({
            requestedScopes: this.opts.scopes,
            usingStoredDeviceToken,
            storedScopes,
            defaultScopes: ["operator.admin"],
          });
          const clientMode = this.opts.mode ?? GATEWAY_CLIENT_MODES.BACKEND;
          const clientId = this.opts.clientName ?? GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT;
          const isBuiltInNodeHost =
            role === "node" &&
            clientMode === GATEWAY_CLIENT_MODES.NODE &&
            clientId === GATEWAY_CLIENT_NAMES.NODE_HOST;
          const negotiatesNodeProtocol = shouldNegotiateLegacyNodeProtocol(this.opts);
          const useLegacyNodeProtocolEnvelope =
            isBuiltInNodeHost &&
            (this.useLegacyNodeProtocolEnvelope ||
              (this.opts.maxProtocol === MIN_NODE_PROTOCOL_VERSION &&
                (this.opts.minProtocol ?? MIN_NODE_PROTOCOL_VERSION) <= MIN_NODE_PROTOCOL_VERSION));
          // Match server admission: only probes and exact node role+mode identities
          // may advertise specialized floors; every other client stays current-only.
          const minProtocol = useLegacyNodeProtocolEnvelope
            ? MIN_NODE_PROTOCOL_VERSION
            : negotiatesNodeProtocol
              ? PROTOCOL_VERSION
              : (this.opts.minProtocol ??
                (clientMode === GATEWAY_CLIENT_MODES.PROBE
                  ? MIN_PROBE_PROTOCOL_VERSION
                  : role === "node" && clientMode === GATEWAY_CLIENT_MODES.NODE
                    ? MIN_NODE_PROTOCOL_VERSION
                    : MIN_CLIENT_PROTOCOL_VERSION));
          const maxProtocol = useLegacyNodeProtocolEnvelope
            ? MIN_NODE_PROTOCOL_VERSION
            : negotiatesNodeProtocol
              ? PROTOCOL_VERSION
              : (this.opts.maxProtocol ?? PROTOCOL_VERSION);
          const { platform, deviceFamily, modelIdentifier } = resolveNodeProtocolClientMetadata(
            this.opts,
            process.platform,
            useLegacyNodeProtocolEnvelope,
          );

          const connectParams: ConnectParams = {
            minProtocol,
            maxProtocol,
            client: {
              id: clientId,
              displayName: this.opts.clientDisplayName,
              version: this.opts.clientVersion ?? DEFAULT_CLIENT_VERSION,
              buildId: this.opts.clientBuildId,
              platform,
              deviceFamily,
              modelIdentifier,
              mode: clientMode,
              instanceId: this.opts.instanceId,
            },
            ...resolveModelCatalogConnect({
              caps: Array.isArray(this.opts.caps) ? this.opts.caps : [],
              modelCatalog: useLegacyNodeProtocolEnvelope ? undefined : this.opts.modelCatalog,
              serverCapabilities,
            }),
            commands: Array.isArray(this.opts.commands) ? this.opts.commands : undefined,
            computerUse:
              useLegacyNodeProtocolEnvelope || this.omitRejectedComputerUse
                ? undefined
                : this.opts.computerUse,
            workerRuns: useLegacyNodeProtocolEnvelope ? undefined : this.opts.workerRuns,
            permissions:
              this.opts.permissions && typeof this.opts.permissions === "object"
                ? this.opts.permissions
                : undefined,
            pathEnv: this.opts.pathEnv,
            auth,
            role,
            scopes,
            device: undefined,
          };
          if (this.opts.deviceIdentity) {
            // The signed payload mirrors server verification exactly; keep metadata
            // normalized here so different hosts sign the same logical device facts.
            const payload = buildDeviceAuthPayloadV3({
              deviceId: this.opts.deviceIdentity.deviceId,
              clientId: this.opts.clientName ?? GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
              clientMode,
              role,
              scopes,
              signedAtMs,
              token: signatureToken ?? null,
              nonce,
              platform,
              deviceFamily,
            });
            const signature = this.deps.signDevicePayload(
              this.opts.deviceIdentity.privateKeyPem,
              payload,
            );
            connectParams.device = {
              id: this.opts.deviceIdentity.deviceId,
              publicKey: this.deps.publicKeyRawBase64UrlFromPem(
                this.opts.deviceIdentity.publicKeyPem,
              ),
              signature,
              signedAt: signedAtMs,
              nonce,
            };
          }
          const assembled: AssembledConnect = {
            params: connectParams,
            authApprovalRuntimeToken,
            authAgentRuntimeIdentityToken,
            resolvedDeviceToken,
            storedScopes,
            storedToken,
            usingStoredDeviceToken,
          };

          const complete = () => {
            authority.assertCurrent();
            this.connectionStoredToken = { generation, token: assembled.storedToken ?? null };
            return assembled;
          };
          if (this.opts.hybridIdentityDeviceAuth) {
            const device = connectParams.device;
            if (!device) {
              throw new Error("hybrid identity requires the existing device identity");
            }
            return Promise.resolve(this.opts.hybridIdentityDeviceAuth(connectParams)).then(
              (proof) => {
                authority.assertCurrent();
                device.hybridIdentity = proof;
                return complete();
              },
            );
          }
          return complete();
        };
        const storedAuth = this.opts.deviceIdentity
          ? this.deviceAuth.load({
              deviceId: this.opts.deviceIdentity.deviceId,
              role,
              env: this.opts.env,
              ...authority,
            })
          : null;
        return storedAuth instanceof Promise ? storedAuth.then(assemble) : assemble(storedAuth);
      },
      buildConnectParams: (assembled) => assembled.params,
      onConnectPlanError: (error) => {
        this.stopped = true;
        const marked = markGatewayConnectAssemblyError(error);
        const msg = `gateway connect failed: ${formatGatewayClientErrorForLog(error)}`;
        if (this.opts.mode === GATEWAY_CLIENT_MODES.PROBE || isGatewayClientStoppedError(error)) {
          this.logDebug(msg);
        } else {
          this.logError(msg);
        }
        return { closeCode: 1008, closeReason: "connect failed", stop: true, error: marked };
      },
      onConnectHello: (helloOk, authority) => {
        const assembled = authority.plan;
        authority.assertCurrent();
        const role = this.opts.role ?? "operator";
        const authInfo = helloOk.auth;
        const observation = this.connectionStoredToken;
        const persisted = () => {
          if (authInfo?.deviceToken && (authInfo.role ?? role) === role && observation) {
            observation.token = authInfo.deviceToken;
          }
          if (this.opts.preferBootstrapToken) {
            // This accepted receipt redeems setup auth even when its transport has retired.
            this.opts.token = undefined;
            this.opts.bootstrapToken = undefined;
            this.opts.password = undefined;
            this.opts.preferBootstrapToken = false;
          }
        };
        let stored: MaybePromise<void> = undefined;
        if (authInfo?.deviceToken && this.opts.deviceIdentity) {
          const tokenRole = authInfo.role ?? role;
          const scopes =
            tokenRole === role && authInfo.deviceToken === assembled.storedToken
              ? (assembled.storedScopes ?? authInfo.scopes ?? [])
              : (authInfo.scopes ?? []);
          if (tokenRole === role && observation) {
            observation.receiptToken = authInfo.deviceToken;
          }
          stored = this.deviceAuth.store(
            {
              deviceId: this.opts.deviceIdentity.deviceId,
              role: tokenRole,
              token: authInfo.deviceToken,
              scopes,
              env: this.opts.env,
              ...(tokenRole === role ? { expectedToken: assembled.storedToken ?? null } : {}),
            },
            persisted,
            (error) => {
              assembled.persistenceFailed = true;
              const reported = this.notifyConnectError(error);
              this.logError(
                `gateway device token persistence failed: ${formatGatewayClientErrorForLog(error)}`,
              );
              return reported;
            },
          );
          if (observation && stored instanceof Promise) {
            observation.persistence = stored;
          }
        } else {
          persisted();
        }
        const complete = () => {
          if (authority.signal.aborted || !this.protocol.connected) {
            return;
          }
          authority.assertCurrent();
          const reconnectWithCurrentNodeProtocol =
            this.useLegacyNodeProtocolEnvelope &&
            shouldNegotiateLegacyNodeProtocol(this.opts) &&
            helloOk.protocol > MIN_NODE_PROTOCOL_VERSION;
          if (reconnectWithCurrentNodeProtocol) {
            this.useLegacyNodeProtocolEnvelope = false;
          }
          this.nodeProtocolTransitionPending = false;
          this.omitRejectedComputerUse = false;
          this.pendingDeviceTokenRetry = false;
          this.deviceTokenRetryBudgetUsed = false;
          this.suppressedTransientPreHelloCleanCloses = 0;
          this.tickIntervalMs =
            typeof helloOk.policy?.tickIntervalMs === "number"
              ? helloOk.policy.tickIntervalMs
              : 30_000;
          if (reconnectWithCurrentNodeProtocol) {
            // A v4 Gateway accepted the exact-v3 probe as a legacy session. Reconnect
            // before reporting readiness so node capabilities are not silently filtered.
            this.protocol.resetReconnectBackoff(250);
            this.protocol.closeSocket(1012, "gateway protocol upgraded");
            return;
          }
          this.lastTick = Date.now();
          this.startTickWatch();
        };
        return stored instanceof Promise ? stored.then(complete) : complete();
      },
      onHello: (hello) => {
        this.opts.onHelloOk?.(hello);
      },
      onConnectFailure: (error, context) => {
        const assembled = context.plan;
        if (assembled.persistenceFailed) {
          return { closeCode: 1008, closeReason: "connect failed" };
        }
        const detailCode =
          error instanceof GatewayClientRequestError
            ? readConnectErrorDetailCode(error.details)
            : null;
        const cleared =
          this.opts.deviceIdentity &&
          assembled.usingStoredDeviceToken &&
          (detailCode === ConnectErrorDetailCodes.AUTH_DEVICE_TOKEN_MISMATCH ||
            detailCode === ConnectErrorDetailCodes.AUTH_DEVICE_TOKEN_STALE ||
            detailCode === ConnectErrorDetailCodes.AUTH_DEVICE_TOKEN_LEGACY)
            ? this.clearDeviceToken(this.opts.deviceIdentity.deviceId, {
                token: assembled.storedToken,
              })
            : undefined;
        const decision = this.resolveConnectRequestFailure(error, assembled);
        return cleared instanceof Promise ? cleared.then(() => decision) : decision;
      },
      resolveClose: (context) => this.resolveClose(context),
      onClose: (context, decision) => {
        clearInterval(this.tickTimer ?? undefined);
        this.tickTimer = null;
        if (decision.notify) {
          // Internal flush errors must not turn a clean pre-hello retry into a connect failure.
          const connectError =
            decision.pendingError instanceof GatewayClientRequestError
              ? decision.pendingError
              : undefined;
          this.opts.onClose?.(
            context.code,
            context.reason,
            describeGatewayClientClose(context, this.transportValidated, connectError),
          );
        }
      },
      notifyStoppedClose: true,
      onConnectError: (error) => this.notifyConnectError(error),
      onReconnectStopped: (error) =>
        this.notifyReconnectPaused({ code: 1008, reason: error.message, detailCode: null }),
      onParseError: (error) =>
        this.logDebug(`gateway client parse error: ${formatGatewayClientErrorForLog(error)}`),
      onEvent: (event) => this.opts.onEvent?.(event),
      onGap: (info) => this.opts.onGap?.(info),
      onRequestTiming: (timing) => this.opts.onRequestTiming?.(timing),
      onActivity: () => {
        this.lastTick = Date.now();
        this.requestTimedOutSinceLastActivity = false;
      },
      onCallbackError: (label, error) =>
        this.logDebug(
          `gateway client ${label === "hello" ? "hello-ok" : label === "gap" ? "event" : label} handler error: ${formatGatewayClientErrorForLog(error)}`,
        ),
      handshake: {
        mode: "require-challenge",
        timeoutMs: connectChallengeTimeoutMs,
        timeoutMessage: (elapsedMs) =>
          `gateway connect challenge timeout (waited ${elapsedMs}ms, limit ${connectChallengeTimeoutMs}ms)`,
      },
      reconnect: { initialMs: 1_000, multiplier: 2, maxMs: 30_000 },
      connectTimeoutMs: handshakeTimeoutMs,
      requestTimeoutMs: this.requestTimeoutMs,
      shouldRetrySocketFactoryError: (error) =>
        !(error instanceof GatewayWebSocketTransportConfigurationError) &&
        !(error instanceof SyntaxError) &&
        !(error instanceof TypeError) &&
        !(error instanceof RangeError),
      rethrowSocketFactoryError: (error) => error instanceof GatewayClientTransportPolicyError,
    });
  }

  /** Current transport state, including CLOSING before the close callback fires.
   * This is not authentication or readiness evidence on its own. */
  get connected(): boolean {
    return !this.stopped && this.protocol.connected;
  }

  getConnectionMetadata(): GatewayClientConnectionMetadata {
    return {
      clientName: this.opts.clientName,
      hasDeviceIdentity: Boolean(this.opts.deviceIdentity),
      mode: this.opts.mode,
      preauthHandshakeTimeoutMs: this.opts.preauthHandshakeTimeoutMs,
    };
  }

  updateNodeManifest(manifest: {
    caps: string[];
    commands: string[];
    computerUse?: ConnectParams["computerUse"];
    /** @deprecated Compatibility for the shipped v1 node-host connect envelope. */
    workerRuns?: ConnectParams["workerRuns"];
  }): void {
    this.opts = {
      ...this.opts,
      caps: [...manifest.caps],
      commands: [...manifest.commands],
      computerUse:
        manifest.computerUse === undefined ? undefined : structuredClone(manifest.computerUse),
      workerRuns: manifest.workerRuns ? structuredClone(manifest.workerRuns) : undefined,
    };
    // Node command declarations are connect metadata. Reconnect so the Gateway
    // can reconcile approval before dispatching a newly available command.
    if (!this.stopped) {
      this.protocol.closeSocket(1012, "node manifest changed");
    }
  }

  start() {
    if (this.stopped) {
      return;
    }
    this.protocol.start();
  }

  private createSocket(
    handlers: GatewayProtocolSocketHandlers,
    handshakeTimeoutMs: number,
  ): GatewayProtocolSocket {
    const url = this.opts.url ?? DEFAULT_GATEWAY_CLIENT_URL;
    const configuredEdgeAuthHeaders = this.opts.edgeAuthHeaders;
    const edgeAuthHeaders =
      configuredEdgeAuthHeaders && Object.keys(configuredEdgeAuthHeaders).length > 0
        ? configuredEdgeAuthHeaders
        : undefined;
    if (edgeAuthHeaders && new URL(url).protocol !== "wss:") {
      throw new GatewayWebSocketTransportConfigurationError(
        "edge auth headers require a wss:// Gateway URL",
      );
    }
    // Block plaintext before device-token lookup. Credentials may be loaded from
    // host storage later in sendConnect(), and chat payloads are sensitive too.
    const transport = resolveGatewayWebSocketTransport({
      url,
      tlsFingerprint: this.opts.tlsFingerprint,
      tlsServerName: this.opts.tlsServerName,
      env: this.opts.env,
      normalizeTlsFingerprint: this.deps.normalizeTlsFingerprint,
      options: {
        // Allow node screen snapshots and other large responses. The challenge
        // timer starts after open, so separately bound the HTTP upgrade here.
        maxPayload: 25 * 1024 * 1024,
        handshakeTimeout: handshakeTimeoutMs,
        ...(this.opts.origin ? { origin: this.opts.origin } : {}),
        ...(edgeAuthHeaders
          ? {
              followRedirects: false,
              headers: edgeAuthHeaders,
            }
          : {}),
      },
    });
    this.deps.beforeConnect();
    let ws: WebSocket;
    // Managed proxies can intercept local traffic; the host owns the bypass
    // lifecycle and must remove it immediately after the socket is created.
    let unregisterGatewayLoopbackBypass: (() => void) | undefined;
    try {
      try {
        unregisterGatewayLoopbackBypass = this.deps.registerGatewayLoopbackBypass(url);
        this.opts.assertConnectionCurrent?.();
      } catch (error) {
        throw new GatewayClientTransportPolicyError(
          error instanceof Error ? error.message : String(error),
        );
      }
      ws = new WebSocket(url, transport.options);
      ws.binaryType = "nodebuffer";
    } finally {
      unregisterGatewayLoopbackBypass?.();
    }
    this.ws = ws;
    this.transportValidated = false;
    let upgradeError: GatewayClientRequestError | undefined;
    ws.on("open", () => {
      this.transportValidated = true;
      handlers.open();
    });
    ws.on("message", (data) => {
      if (this.opts.role === "node") {
        this.logDebug(
          `gateway node socket message received: ${JSON.stringify({
            atMs: Date.now(),
            bytes: Array.isArray(data)
              ? data.reduce((total, part) => total + part.byteLength, 0)
              : data.byteLength,
          })}`,
        );
      }
      handlers.message(rawDataToString(data));
    });
    ws.on("close", (code, reason) => {
      const reasonText = reason.toString();
      if (this.ws === ws) {
        this.ws = null;
      }
      this.resolvePendingStop(ws);
      handlers.close(code, reasonText);
    });
    ws.on("unexpected-response", (request: ClientRequest, response: IncomingMessage) => {
      void readUpgradeErrorBody(response).then((body) => {
        const statusCode = response.statusCode;
        const parsedError = safeParseJsonRecord(body)?.error;
        const gatewayError = isRecord(parsedError) ? parsedError : undefined;
        const rawLocation = response.headers.location;
        const location = rawLocation
          ? redactSensitiveUrlLikeString(
              Array.isArray(rawLocation) ? (rawLocation[0] ?? "") : rawLocation,
            )
          : undefined;
        upgradeError = new GatewayClientRequestError({
          code: "UNAVAILABLE",
          message: `gateway rejected websocket upgrade (HTTP ${statusCode ?? "unknown"}). Check the gateway or proxy logs.`,
          retryable: true,
          details: {
            reason: "websocket-upgrade-rejected",
            ...(statusCode === undefined ? {} : { httpStatus: statusCode }),
            ...(location ? { location } : {}),
            ...(typeof gatewayError?.type === "string"
              ? { gatewayErrorType: gatewayError.type }
              : {}),
          },
        });
        handlers.error(upgradeError);
        request.destroy();
        ws.close();
      });
    });
    ws.on("error", (err) => {
      if (upgradeError) {
        return;
      }
      // ws abortHandshake emits this timeout without an errno. Normalize it at
      // the dependency boundary so RPC callers retain socket-unavailable recovery.
      if (err.message === "Opening handshake has timed out") {
        Object.assign(err, { code: "ETIMEDOUT" });
      }
      this.logDebug(`gateway client error: ${formatGatewayClientErrorForLog(err)}`);
      handlers.error(err instanceof Error ? err : new Error(String(err)));
    });
    return {
      isOpen: () => ws.readyState === WebSocket.OPEN,
      send: (data) => {
        // Authentication and startup retries can yield after connection admission.
        this.opts.assertConnectionCurrent?.();
        ws.send(data);
      },
      close: (code, reason) => ws.close(code, reason),
    };
  }

  stop() {
    void this.beginStop();
  }

  async stopAndWait(opts?: { timeoutMs?: number }): Promise<void> {
    // Teardown includes accepted storage work as well as transport closure.
    const stopPromise = this.beginStop();
    const timeoutMs =
      opts?.timeoutMs === undefined
        ? STOP_AND_WAIT_TIMEOUT_MS
        : resolveSafeTimeoutDelayMs(opts.timeoutMs);
    try {
      await raceWithTimeout(
        Promise.resolve(stopPromise),
        timeoutMs,
        () => {
          throw new Error(`gateway client stop timed out after ${timeoutMs}ms`);
        },
        { ref: false },
      );
    } finally {
      // The transport deadline must never abandon accepted durable operations.
      await this.deviceAuth.drain();
    }
  }

  private beginStop(): Promise<void> | null {
    this.stopped = true;
    this.pendingDeviceTokenRetry = false;
    this.deviceTokenRetryBudgetUsed = false;
    clearInterval(this.tickTimer ?? undefined);
    this.tickTimer = null;
    if (this.pendingStop) {
      return this.pendingStop.promise;
    }
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      // The package declaration build targets ES2023, which has no Promise.withResolvers.
      let resolve: () => void = () => {};
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      const pendingStop: PendingStop = { ws, promise, resolve };
      this.pendingStop = pendingStop;
      const forceTerminateTimer = setTimeout(() => {
        try {
          ws.terminate();
        } finally {
          this.resolvePendingStop(ws);
        }
      }, FORCE_STOP_TERMINATE_GRACE_MS);
      forceTerminateTimer.unref?.();
      pendingStop.terminateTimer = forceTerminateTimer;
      if (this.protocol.connecting) {
        const error = new Error("gateway client stopped");
        this.notifyConnectError(error);
        this.logDebug(`gateway connect failed: ${formatGatewayClientErrorForLog(error)}`);
      }
      this.protocol.stop();
      return pendingStop.promise;
    }
    this.protocol.stop();
    return null;
  }

  private resolvePendingStop(ws: WebSocket): void {
    if (this.pendingStop?.ws !== ws) {
      return;
    }
    const { resolve, terminateTimer } = this.pendingStop;
    if (terminateTimer) {
      clearTimeout(terminateTimer);
    }
    this.pendingStop = null;
    resolve();
  }

  private logDebug(message: string): void {
    this.deps.logDebug(this.deps.redactForLog(message));
  }

  private logError(message: string): void {
    this.deps.logError(this.deps.redactForLog(message));
  }

  private shouldRetryWithAlternateNodeProtocol(error: GatewayProtocolRequestError): boolean {
    if (
      !shouldNegotiateLegacyNodeProtocol(this.opts) ||
      !(error instanceof GatewayClientRequestError)
    ) {
      return false;
    }
    const detailCode = readConnectErrorDetailCode(error.details);
    const expectedProtocol = (error.details as { expectedProtocol?: unknown } | null | undefined)
      ?.expectedProtocol;
    return (
      expectedProtocol ===
        (this.useLegacyNodeProtocolEnvelope ? PROTOCOL_VERSION : MIN_NODE_PROTOCOL_VERSION) &&
      (detailCode === ConnectErrorDetailCodes.PROTOCOL_MISMATCH ||
        normalizeGatewayErrorText(error.message).includes("protocol mismatch"))
    );
  }

  private resolveApprovedGrantScopes(error: GatewayProtocolRequestError): string[] | undefined {
    const pairing =
      this.opts.fitScopesToApprovedGrant && error instanceof GatewayClientRequestError
        ? readPairingConnectErrorDetails(error.details)
        : null;
    if (pairing?.reason !== "scope-upgrade" || !pairing.approvedScopes?.length) {
      return undefined;
    }
    const scopes = this.opts.fitScopesToApprovedGrant?.(pairing.approvedScopes);
    const requested = new Set(this.opts.scopes ?? []);
    // One retry per grant: an identical request would only be refused again.
    return scopes && (scopes.length !== requested.size || scopes.some((s) => !requested.has(s)))
      ? scopes
      : undefined;
  }

  private resolveConnectRequestFailure(
    error: GatewayProtocolRequestError,
    assembled: AssembledConnect,
  ) {
    // Both v3 and early v4 Gateways validate fields before negotiating the version.
    if (
      assembled.params.computerUse &&
      shouldNegotiateLegacyNodeProtocol(this.opts) &&
      this.isUnsupportedConnectField(error, "at root: unexpected property 'computeruse'")
    ) {
      this.omitRejectedComputerUse = true;
      this.protocol.resetReconnectBackoff(250);
      return { closeCode: 1008, closeReason: "connect retry" };
    }
    if (this.shouldRetryWithAlternateNodeProtocol(error)) {
      const resetBackoff = !this.nodeProtocolTransitionPending;
      this.useLegacyNodeProtocolEnvelope = !this.useLegacyNodeProtocolEnvelope;
      this.nodeProtocolTransitionPending = true;
      if (resetBackoff) {
        this.protocol.resetReconnectBackoff(250);
      }
      this.logDebug(
        this.useLegacyNodeProtocolEnvelope
          ? `gateway rejected protocol v${PROTOCOL_VERSION}; retrying node host with protocol v${MIN_NODE_PROTOCOL_VERSION}`
          : `gateway rejected protocol v${MIN_NODE_PROTOCOL_VERSION}; retrying node host with protocol v${PROTOCOL_VERSION}`,
      );
      return { closeCode: 1008, closeReason: "connect retry" };
    }
    this.nodeProtocolTransitionPending = false;
    const grantScopes = this.resolveApprovedGrantScopes(error);
    if (grantScopes) {
      this.opts = { ...this.opts, scopes: grantScopes };
      this.approvedGrantRetryPending = true;
      this.protocol.resetReconnectBackoff(250);
      this.logDebug("gateway refused a scope upgrade; retrying within the approved grant");
      return { closeCode: 1008, closeReason: "connect retry" };
    }
    const detailCode =
      error instanceof GatewayClientRequestError ? readConnectErrorDetailCode(error.details) : null;
    const shouldRetryWithDeviceToken = shouldRetryGatewayWithDeviceToken({
      retryBudgetUsed: this.deviceTokenRetryBudgetUsed,
      currentDeviceToken: assembled.resolvedDeviceToken,
      explicitToken: this.opts.token?.trim() || undefined,
      storedToken: assembled.storedToken,
      trustedEndpoint: this.isTrustedDeviceRetryEndpoint(),
      errorDetails: error instanceof GatewayClientRequestError ? error.details : undefined,
    });
    if (shouldRetryWithDeviceToken) {
      this.pendingDeviceTokenRetry = true;
      this.deviceTokenRetryBudgetUsed = true;
      this.protocol.resetReconnectBackoff(250);
    }
    const startupRetryAfterMs = resolveGatewayStartupRetryAfterMs(error);
    if (startupRetryAfterMs !== null) {
      this.logDebug(`gateway connect failed: ${formatGatewayClientErrorForLog(error)}`);
      return {
        closeCode: 1013,
        closeReason: "gateway starting",
        reconnectDelayMs: startupRetryAfterMs,
      };
    }
    if (
      assembled.authAgentRuntimeIdentityToken &&
      this.isUnsupportedConnectField(error, "agentruntimeidentitytoken")
    ) {
      const unsupportedIdentityError = new Error(
        "gateway rejected required agent runtime identity auth field; refusing to retry without it",
      );
      this.stopped = true;
      this.notifyConnectError(unsupportedIdentityError);
      this.logError(`gateway connect failed: ${unsupportedIdentityError.message}`);
      return { closeCode: 1008, closeReason: "connect failed", stop: true };
    }
    if (
      !this.approvalRuntimeTokenRetryBudgetUsed &&
      assembled.authApprovalRuntimeToken &&
      this.isUnsupportedConnectField(error, "approvalruntimetoken")
    ) {
      this.approvalRuntimeTokenCompatibilityDisabled = true;
      this.approvalRuntimeTokenRetryBudgetUsed = true;
      this.protocol.resetReconnectBackoff(250);
      this.logDebug("gateway rejected approval runtime auth field; retrying without it");
      return { closeCode: 1008, closeReason: "connect retry" };
    }
    this.notifyConnectError(error);
    const message = `gateway connect failed: ${formatGatewayClientErrorForLog(error)}`;
    if (
      this.stopped ||
      this.opts.mode === GATEWAY_CLIENT_MODES.PROBE ||
      isGatewayClientStoppedError(error) ||
      detailCode === ConnectErrorDetailCodes.AUTH_RATE_LIMITED
    ) {
      this.logDebug(message);
    } else {
      this.logError(message);
    }
    return {
      closeCode: 1008,
      closeReason: "connect failed",
    };
  }

  private resolveClose(context: GatewayProtocolCloseContext) {
    const accessDenial = readGatewayOperatorAccessClose(context.code, context.reason);
    const closeError = accessDenial
      ? new GatewayClientRequestError(accessDenial)
      : context.connectFailure?.error;
    const details =
      closeError instanceof GatewayClientRequestError ? closeError.details : undefined;
    const detailCode = readConnectErrorDetailCode(details);
    const info = describeGatewayClientClose(context, this.transportValidated, closeError);
    if (this.approvedGrantRetryPending) {
      this.approvedGrantRetryPending = false;
      return { retry: true, notify: false };
    }
    if (context.code === 1013 && context.connectFailure?.reconnectDelayMs !== undefined) {
      return {
        retry: true,
        notify: this.opts.notifyOnStartupRetry === true,
        reconnectDelayMs: context.connectFailure.reconnectDelayMs,
      };
    }
    if (
      info.transientPreHelloCleanClose &&
      this.suppressedTransientPreHelloCleanCloses < MAX_SUPPRESSED_TRANSIENT_PRE_HELLO_CLEAN_CLOSES
    ) {
      this.suppressedTransientPreHelloCleanCloses += 1;
      return {
        retry: true,
        notify: true,
        pendingError: new Error("gateway transient pre-hello clean close"),
      };
    }
    if (
      info.transientPreHelloCleanClose ||
      (context.connectRequestSent && !context.helloReceived && !context.connectFailure)
    ) {
      const error = new Error(`gateway closed (${context.code}): ${context.reason}`);
      this.notifyConnectError(error);
      this.logError(`gateway connect failed: ${formatGatewayClientErrorForLog(error)}`);
    }
    this.clearStaleDeviceTokenForClose(context);
    if (
      shouldPauseGatewayReconnect({
        details,
        deviceTokenRetryPending: this.pendingDeviceTokenRetry,
        tokenMismatchIsTerminal: true,
        protocolMismatchIsTerminal: !this.nodeProtocolTransitionPending,
        clientVersionMismatchIsTerminal: true,
      })
    ) {
      this.notifyReconnectPaused({ code: context.code, reason: context.reason, detailCode });
      return { retry: false, notify: true, pendingError: closeError };
    }
    return {
      retry: true,
      notify: true,
      reconnectDelayMs: context.connectFailure?.reconnectDelayMs,
      pendingError: closeError,
    };
  }

  private clearStaleDeviceTokenForClose(context: GatewayProtocolCloseContext): void {
    const { code, reason, generation } = context;
    if (
      code !== 1008 ||
      !normalizeGatewayErrorText(reason).includes("device token mismatch") ||
      !this.opts.deviceIdentity
    ) {
      return;
    }
    const observation =
      this.connectionStoredToken?.generation === generation
        ? this.connectionStoredToken
        : { token: undefined };
    void this.clearDeviceToken(
      this.opts.deviceIdentity.deviceId,
      observation,
      () => !this.opts.token && !this.opts.password,
    );
  }

  private clearDeviceToken(
    deviceId: string,
    observation: DeviceAuthTokenObservation,
    canClear = () => true,
  ) {
    const failed = (error: unknown) => {
      this.logDebug(
        `failed clearing stale device-auth token for device ${deviceId}: ${String(error)}`,
      );
    };
    const cleared = () => this.logDebug(`cleared stale device-auth token for device ${deviceId}`);
    try {
      const result = this.deviceAuth.clear(
        {
          deviceId,
          role: this.opts.role ?? "operator",
          env: this.opts.env,
          // Cleanup follows a received rejection even after its transport retires.
          assertCurrent: () => {
            if (this.stopped) {
              throw new Error("gateway client stopped");
            }
          },
        },
        observation,
        canClear,
      );
      return result instanceof Promise ? result.then(cleared, failed) : cleared();
    } catch (error) {
      failed(error);
    }
  }

  private notifyConnectError(error: Error): boolean {
    if (!this.opts.onConnectError) {
      return false;
    }
    try {
      this.opts.onConnectError(error);
      return true;
    } catch (err) {
      this.logDebug(
        `gateway client connect error handler error: ${formatGatewayClientErrorForLog(err)}`,
      );
      return false;
    }
  }

  private notifyReconnectPaused(info: GatewayReconnectPausedInfo): void {
    try {
      this.opts.onReconnectPaused?.(info);
    } catch (err) {
      this.logDebug(
        `gateway client reconnect paused handler error: ${formatGatewayClientErrorForLog(err)}`,
      );
    }
  }

  private isUnsupportedConnectField(error: unknown, field: string): boolean {
    if (!(error instanceof GatewayClientRequestError) || error.gatewayCode !== "INVALID_REQUEST") {
      return false;
    }
    const message = normalizeGatewayErrorText(error.message);
    return message.includes("invalid connect params") && message.includes(field);
  }

  private isTrustedDeviceRetryEndpoint(): boolean {
    const rawUrl = this.opts.url ?? "ws://127.0.0.1:18789";
    try {
      const parsed = new URL(rawUrl);
      const protocol =
        parsed.protocol === "https:"
          ? "wss:"
          : parsed.protocol === "http:"
            ? "ws:"
            : parsed.protocol;
      if (isGatewayLoopbackHost(parsed.hostname)) {
        return true;
      }
      return protocol === "wss:" && Boolean(this.opts.tlsFingerprint?.trim());
    } catch {
      return false;
    }
  }

  private startTickWatch() {
    clearInterval(this.tickTimer ?? undefined);
    const rawMinInterval = this.opts.tickWatchMinIntervalMs;
    const minInterval =
      typeof rawMinInterval === "number" && Number.isFinite(rawMinInterval)
        ? Math.max(1, Math.min(30_000, rawMinInterval))
        : 1000;
    const interval = resolveSafeTimeoutDelayMs(Math.max(this.tickIntervalMs, minInterval));
    this.tickTimer = setInterval(() => {
      if (this.stopped) {
        return;
      }
      if (!this.lastTick) {
        return;
      }
      const allPendingRequestsHaveTimeouts =
        this.protocol.hasPendingRequests && !this.protocol.hasUnboundedPendingRequests;
      // Finite requests own their deadline until one expires without further
      // inbound activity. New overlapping requests must not defer a dead socket
      // forever; unbounded requests never defer the transport watchdog.
      if (allPendingRequestsHaveTimeouts && !this.requestTimedOutSinceLastActivity) {
        return;
      }
      const gap = Date.now() - this.lastTick;
      const rawTimeoutMs = this.opts.tickWatchTimeoutMs;
      // Normal gateways use the server-advertised tick interval. Long-running
      // harness clients can widen the threshold without mutating internals.
      const timeoutMs =
        typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs)
          ? Math.max(1, rawTimeoutMs)
          : this.tickIntervalMs * 2;
      if (gap > timeoutMs) {
        this.protocol.closeSocket(4000, "tick timeout");
      }
    }, interval);
  }

  async request<T = Record<string, unknown>>(
    method: string,
    params?: unknown,
    opts?: GatewayClientRequestOptions,
  ): Promise<T> {
    const expectFinal = opts?.expectFinal === true;
    const timeoutMs =
      opts?.timeoutMs === null
        ? null
        : typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
          ? opts.timeoutMs
          : expectFinal
            ? null
            : this.requestTimeoutMs;
    return this.protocol.request<T>(method, params, {
      ...opts,
      expectFinal,
      timeoutMs,
    });
  }
}
