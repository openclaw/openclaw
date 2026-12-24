import { randomUUID } from "node:crypto";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { gatewayOriginScope } from "../../packages/gateway-client/src/gateway-origin-scope.js";
import { startGatewayClientWhenEventLoopReady } from "../../packages/gateway-client/src/readiness.js";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { classifyGatewayConnectFailure } from "../../packages/gateway-protocol/src/connect-error-details.js";
import {
  readMissingScopeError,
  type MissingScopeErrorDetails,
} from "../../packages/gateway-protocol/src/gateway-error-details.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  loadDeviceAuthTokenReadOnly,
  loadOriginDeviceTokenReadOnly,
} from "../infra/device-auth-store.js";
import { deviceAuthTokenForWire } from "../infra/device-pairing-token-utils.js";
import { publicKeyRawBase64UrlFromEd25519Pem } from "../infra/ed25519-signature.js";
import { formatErrorMessage } from "../infra/errors.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import type { SystemPresence } from "../infra/system-presence.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import type { StatusSummary } from "../status/summary.js";
import { resolveSafeTimeoutDelayMs } from "../utils/timer-delay.js";
import {
  GatewayClient,
  type GatewayClientOptions,
  GatewayClientRequestError,
  isGatewayProtocolResponseError,
} from "./client.js";
import { resolveGatewayDeviceAuthRoute } from "./connection-details.js";
import type { ExplicitGatewayAuth } from "./credentials.js";
import {
  gatewayEdgeAuthValueForTarget,
  normalizeEdgeAuthHeadersConfig,
  resolveEdgeAuthHeaders,
  type EdgeAuthHeadersConfig,
} from "./edge-auth.js";
import { isLoopbackHost } from "./net.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./operator-scopes.js";

export type GatewayProbeAuth = ExplicitGatewayAuth;

export type GatewayProbeClose = {
  code: number;
  reason: string;
  hint?: string;
};

export type GatewayProbeCapability =
  | "unknown"
  | "pairing_pending"
  | "connected_no_operator_scope"
  | "read_only"
  | "write_capable"
  | "admin_capable";

export type GatewayProbeAuthSummary = {
  role: string | null;
  scopes: string[];
  capability: GatewayProbeCapability;
};

export type GatewayProbeServerSummary = {
  version: string | null;
  buildId?: string;
  connId: string | null;
};

export type GatewayProbeResult = {
  ok: boolean;
  startupPhase?: string;
  gatewayReached?: true;
  url: string;
  connectLatencyMs: number | null;
  error: string | null;
  connectErrorDetails?: unknown;
  missingScopeErrorDetails?: MissingScopeErrorDetails;
  close: GatewayProbeClose | null;
  auth: GatewayProbeAuthSummary;
  server?: GatewayProbeServerSummary;
  health: unknown;
  status: Partial<StatusSummary> | null;
  presence: SystemPresence[] | null;
  configSnapshot: unknown;
};

type GatewayProbeDetailLevel = "none" | "presence" | "config" | "full" | "health";

const MIN_PROBE_TIMEOUT_MS = 250;
const DEVICE_IDENTITY_REQUIRED_CLOSE_CODE = 1008;
const DEVICE_IDENTITY_REQUIRED_CLOSE_REASON = "device identity required";
const DEVICE_REQUIRED_PROBE_FAILURE_THRESHOLD = 3;
const DEVICE_REQUIRED_PROBE_TTL_MS = 5 * 60_000;
const PROBE_CLIENT_STOP_TIMEOUT_MS = 1_000;
const DEVICE_REQUIRED_PROBE_CACHE_LIMIT = 500;

type DeviceRequiredProbeCacheEntry = {
  failures: number;
  firstFailureAtMs: number;
};

const deviceRequiredProbeCache = new Map<string, DeviceRequiredProbeCacheEntry>();

export function clampProbeTimeoutMs(timeoutMs: number): number {
  return resolveSafeTimeoutDelayMs(timeoutMs, { minMs: MIN_PROBE_TIMEOUT_MS });
}

function formatProbeCloseError(close: GatewayProbeClose): string {
  return `gateway closed (${close.code}): ${close.reason}`;
}

function isDeviceIdentityRequiredClose(close: GatewayProbeClose | null): boolean {
  return (
    close?.code === DEVICE_IDENTITY_REQUIRED_CLOSE_CODE &&
    close.reason.trim().toLowerCase() === DEVICE_IDENTITY_REQUIRED_CLOSE_REASON
  );
}

function hasProbeAuth(auth: GatewayProbeAuth | undefined): boolean {
  return Boolean(auth?.token?.trim() || auth?.password?.trim());
}

function shouldShortCircuitDeviceRequiredProbe(cacheKey: string, nowMs: number): boolean {
  const entry = deviceRequiredProbeCache.get(cacheKey);
  if (!entry) {
    return false;
  }
  if (nowMs - entry.firstFailureAtMs >= DEVICE_REQUIRED_PROBE_TTL_MS) {
    deviceRequiredProbeCache.delete(cacheKey);
    return false;
  }
  return entry.failures >= DEVICE_REQUIRED_PROBE_FAILURE_THRESHOLD;
}

function noteDeviceRequiredProbeFailure(cacheKey: string, nowMs: number): void {
  const existing = deviceRequiredProbeCache.get(cacheKey);
  if (!existing || nowMs - existing.firstFailureAtMs >= DEVICE_REQUIRED_PROBE_TTL_MS) {
    deviceRequiredProbeCache.set(cacheKey, { failures: 1, firstFailureAtMs: nowMs });
    pruneMapToMaxSize(deviceRequiredProbeCache, DEVICE_REQUIRED_PROBE_CACHE_LIMIT);
    return;
  }
  existing.failures += 1;
}

function emptyProbeAuth(): GatewayProbeAuthSummary {
  return {
    role: null,
    scopes: [],
    capability: "unknown",
  };
}

function emptyProbeServer(): GatewayProbeServerSummary {
  return {
    version: null,
    connId: null,
  };
}

function makeDeviceRequiredShortCircuitResult(url: string): GatewayProbeResult {
  const close = {
    code: DEVICE_IDENTITY_REQUIRED_CLOSE_CODE,
    reason: DEVICE_IDENTITY_REQUIRED_CLOSE_REASON,
    hint: "check short-circuited by recent device-required rejections",
  };
  return {
    ok: false,
    url,
    connectLatencyMs: null,
    error: formatProbeCloseError(close),
    close,
    auth: emptyProbeAuth(),
    server: emptyProbeServer(),
    health: null,
    status: null,
    presence: null,
    configSnapshot: null,
  };
}

export function resolveProbeAuthSummary(params: {
  role?: string | null;
  scopes?: string[];
  authMetadataPresent?: boolean;
  connectErrorDetails?: unknown;
  error?: string | null;
  close?: GatewayProbeClose | null;
  verifiedRead?: boolean;
  connectLatencyMs?: number | null;
}): GatewayProbeAuthSummary {
  const scopes = Array.isArray(params.scopes) ? params.scopes : [];
  let capability: GatewayProbeCapability = "unknown";
  if (
    classifyGatewayConnectFailure({
      details: params.connectErrorDetails,
      reason: params.close?.reason,
      message: params.error,
    }).kind === "pairing-required"
  ) {
    capability = "pairing_pending";
  } else if (scopes.includes(ADMIN_SCOPE)) {
    capability = "admin_capable";
  } else if (scopes.includes(WRITE_SCOPE)) {
    capability = "write_capable";
  } else if (scopes.includes(READ_SCOPE) || params.verifiedRead === true) {
    capability = "read_only";
  } else if (params.connectLatencyMs != null && params.authMetadataPresent === true) {
    capability = "connected_no_operator_scope";
  }
  return { role: params.role ?? null, scopes, capability };
}

export async function probeGateway(opts: {
  url: string;
  originScopedDeviceAuth?: boolean;
  configuredRemote?: boolean;
  sshTunnel?: GatewayClientOptions["sshTunnel"];
  preparedSshTunnel?: GatewayClientOptions["preparedSshTunnel"];
  suppressStoredDeviceAuth?: boolean;
  auth?: GatewayProbeAuth;
  config?: OpenClawConfig;
  timeoutMs: number;
  preauthHandshakeTimeoutMs?: number;
  includeDetails?: boolean;
  detailLevel?: GatewayProbeDetailLevel;
  expectedAppliedConfigHash?: string | null;
  tlsFingerprint?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<GatewayProbeResult> {
  const startedAt = monotonicNow();
  const instanceId = randomUUID();
  let connectLatencyMs: number | null = null;
  let connectError: string | null = null;
  let connectErrorDetails: unknown = null;
  let gatewayReached = false;
  let close: GatewayProbeClose | null = null;
  let auth = emptyProbeAuth();
  let server = emptyProbeServer();
  let authMetadataPresent = false;

  const detailLevel = opts.includeDetails === false ? "none" : (opts.detailLevel ?? "full");
  const tlsFingerprint =
    opts.tlsFingerprint ||
    (opts.url.trim() === opts.config?.gateway?.remote?.url?.trim()
      ? opts.config?.gateway?.remote?.tlsFingerprint
      : undefined);
  const remote = Boolean(opts.originScopedDeviceAuth || opts.sshTunnel);
  const route = resolveGatewayDeviceAuthRoute({
    config: opts.config ?? {},
    url: opts.url,
    remote,
    configuredRemote: opts.configuredRemote,
    tlsFingerprint,
    sshRoute: opts.sshTunnel,
  });
  let deviceAuthScope =
    opts.suppressStoredDeviceAuth && !route.sshTunnel
      ? undefined
      : (route.deviceAuthScope ?? gatewayOriginScope(opts.url));
  let preparedDeviceAuth: GatewayClientOptions["preparedDeviceAuth"];

  const deviceIdentity = await (async () => {
    try {
      if (opts.suppressStoredDeviceAuth || !deviceAuthScope || !URL.canParse(opts.url)) {
        return null;
      }
      const loopback = isLoopbackHost(new URL(opts.url).hostname);
      if (remote && loopback && !route.bound && !hasProbeAuth(opts.auth)) {
        return null;
      }
      const identityModule = await import("../infra/device-identity-async.js");
      const identity = await identityModule.loadDeviceIdentityIfPresentAsync({ env: opts.env });
      if (!identity) {
        return null;
      }
      const lookup = { deviceId: identity.deviceId, role: "operator", env: opts.env };
      let cachedOperatorToken =
        !remote && loopback ? await loadDeviceAuthTokenReadOnly(lookup) : null;
      if (cachedOperatorToken) {
        deviceAuthScope = undefined;
      } else {
        cachedOperatorToken = await loadOriginDeviceTokenReadOnly({
          ...lookup,
          gatewayScope: deviceAuthScope,
        });
        if (cachedOperatorToken && !remote && loopback && !hasProbeAuth(opts.auth)) {
          const { loadPairedDevicePairingStoreRecordReadOnly } =
            await import("../infra/device-pairing-store-readonly.js");
          const { verifyPairingToken } = await import("../infra/pairing-token.js");
          const paired = await loadPairedDevicePairingStoreRecordReadOnly(
            identity.deviceId,
            resolveStateDir(opts.env),
          );
          const issuedToken = paired?.tokens?.operator;
          if (
            paired?.publicKey !== publicKeyRawBase64UrlFromEd25519Pem(identity.publicKeyPem) ||
            !issuedToken ||
            issuedToken.revokedAtMs ||
            !verifyPairingToken(
              cachedOperatorToken.token.trim(),
              deviceAuthTokenForWire(issuedToken),
            )
          ) {
            return null;
          }
          preparedDeviceAuth = cachedOperatorToken;
        }
      }
      return cachedOperatorToken ? identity : null;
    } catch {
      return null;
    }
  })();
  const cacheUrl = remote && route.bound && deviceAuthScope ? deviceAuthScope : opts.url;
  const cacheKey = URL.parse(cacheUrl)?.href ?? cacheUrl;
  const cacheEligible = deviceIdentity == null && !hasProbeAuth(opts.auth);
  if (cacheEligible && shouldShortCircuitDeviceRequiredProbe(cacheKey, Date.now())) {
    return makeDeviceRequiredShortCircuitResult(opts.url);
  }
  const initialProbeTimeoutMs = clampProbeTimeoutMs(opts.timeoutMs);
  const edgeAuthConfig: EdgeAuthHeadersConfig | undefined = normalizeEdgeAuthHeadersConfig(
    gatewayEdgeAuthValueForTarget({ config: opts.config ?? {}, targetUrl: opts.url }),
  );
  const edgeAuthHeaders = await resolveEdgeAuthHeaders({
    config: opts.config ?? {},
    value: edgeAuthConfig,
    targetUrl: opts.url,
    env: opts.env ?? process.env,
  });

  return await new Promise<GatewayProbeResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | undefined;
    const startAbort = new AbortController();
    const clearProbeTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const armProbeTimer = (onTimeout: () => void) => {
      clearProbeTimer();
      timer = setTimeout(onTimeout, resolveSafeTimeoutDelayMs(initialProbeTimeoutMs));
    };
    const settle = (
      result: Omit<GatewayProbeResult, "url" | "connectErrorDetails"> & {
        connectErrorDetails?: unknown;
      },
    ) => {
      if (settled) {
        return;
      }
      settled = true;
      if (onAbort) {
        opts.signal?.removeEventListener("abort", onAbort);
        onAbort = undefined;
      }
      startAbort.abort();
      clearProbeTimer();
      void (async () => {
        try {
          await client.stopAndWait({ timeoutMs: PROBE_CLIENT_STOP_TIMEOUT_MS });
        } catch {
          client.stop();
        }
        if (result.ok) {
          deviceRequiredProbeCache.delete(cacheKey);
        } else if (
          cacheEligible &&
          result.gatewayReached &&
          isDeviceIdentityRequiredClose(result.close)
        ) {
          noteDeviceRequiredProbeFailure(cacheKey, Date.now());
        }
        const { connectErrorDetails: resultConnectErrorDetails, ...rest } = result;
        resolve({
          url: opts.url,
          ...rest,
          ...(resultConnectErrorDetails != null
            ? { connectErrorDetails: resultConnectErrorDetails }
            : {}),
        });
      })();
    };
    const settleProbe = (
      params: {
        ok: boolean;
        error: string | null;
        missingScopeErrorDetails?: MissingScopeErrorDetails;
        verifiedRead?: boolean;
      },
      details: Partial<
        Pick<GatewayProbeResult, "health" | "status" | "presence" | "configSnapshot">
      > = {},
    ) => {
      settle({
        ok: params.ok,
        ...(gatewayReached ? { gatewayReached: true as const } : {}),
        connectLatencyMs,
        error: params.error,
        ...(params.missingScopeErrorDetails
          ? { missingScopeErrorDetails: params.missingScopeErrorDetails }
          : {}),
        connectErrorDetails,
        close,
        auth: resolveProbeAuthSummary({
          role: auth.role,
          scopes: auth.scopes,
          authMetadataPresent,
          connectErrorDetails,
          error: params.error,
          close,
          verifiedRead: params.verifiedRead,
          connectLatencyMs,
        }),
        server,
        health: null,
        status: null,
        presence: null,
        configSnapshot: null,
        ...details,
      });
    };

    const client = new GatewayClient({
      url: opts.url,
      sshTunnel: route.sshTunnel,
      preparedSshTunnel: opts.preparedSshTunnel,
      ...(deviceAuthScope ? { deviceAuthScope } : {}),
      ...(preparedDeviceAuth ? { preparedDeviceAuth } : {}),
      token: opts.auth?.token,
      password: opts.auth?.password,
      edgeAuthHeaders,
      tlsFingerprint,
      preauthHandshakeTimeoutMs: opts.preauthHandshakeTimeoutMs,
      env: opts.env,
      scopes: [READ_SCOPE],
      clientName: GATEWAY_CLIENT_NAMES.CLI,
      mode: GATEWAY_CLIENT_MODES.PROBE,
      sharedStateMode: "read-only",
      instanceId,
      deviceIdentity,
      onConnectError: (err) => {
        connectError = formatErrorMessage(err);
        connectErrorDetails = err instanceof GatewayClientRequestError ? err.details : null;
        gatewayReached ||= isGatewayProtocolResponseError(err);
      },
      onClose: (code, reason, info) => {
        close = { code, reason };
        gatewayReached ||= isGatewayProtocolResponseError(info?.connectError);
        if (connectLatencyMs == null) {
          if (info?.transportValidated === true) {
            connectLatencyMs = Math.round(monotonicNow() - startedAt);
          }
          settleProbe({
            ok: false,
            error: connectError || formatProbeCloseError(close),
          });
        }
      },
      onHelloOk: (hello) => {
        gatewayReached = true;
        void (async () => {
          connectLatencyMs = Math.round(monotonicNow() - startedAt);
          authMetadataPresent = typeof hello?.auth === "object" && hello.auth !== null;
          server = {
            version: typeof hello?.server?.version === "string" ? hello.server.version : null,
            ...(typeof hello?.server?.buildId === "string"
              ? { buildId: hello.server.buildId }
              : {}),
            connId: typeof hello?.server?.connId === "string" ? hello.server.connId : null,
          };
          auth = resolveProbeAuthSummary({
            role: typeof hello?.auth?.role === "string" ? hello.auth.role : null,
            scopes: filterStringEntries(hello?.auth?.scopes),
            authMetadataPresent,
          });
          if (
            opts.expectedAppliedConfigHash !== undefined &&
            (!opts.expectedAppliedConfigHash ||
              hello.snapshot?.appliedConfigHash !== opts.expectedAppliedConfigHash)
          ) {
            settleProbe({
              ok: false,
              error:
                "Gateway has not confirmed application of the saved configuration; reload or restart may still be pending.",
            });
            return;
          }
          if (detailLevel === "none") {
            settleProbe({
              ok: true,
              error: null,
              verifiedRead: false,
            });
            return;
          }
          if (detailLevel === "health") {
            const connected = { ok: true, error: null };
            if (!hello.features?.methods?.includes("health")) {
              settleProbe(connected);
              return;
            }
            armProbeTimer(() => settleProbe(connected));
            try {
              const health = await client.request("health");
              settleProbe({ ...connected, verifiedRead: true }, { health });
            } catch {
              settleProbe(connected);
            }
            return;
          }
          armProbeTimer(() => {
            settleProbe({
              ok: false,
              error: "timeout",
            });
          });
          try {
            const fullDetails = detailLevel !== "presence" && detailLevel !== "config";
            const [health, status, presence, configSnapshot] = await Promise.all([
              fullDetails ? client.request("health") : null,
              fullDetails ? client.request<Partial<StatusSummary>>("status") : null,
              detailLevel !== "config" ? client.request("system-presence") : null,
              detailLevel !== "presence" ? client.request("config.get", {}) : null,
            ]);
            settleProbe(
              { ok: true, error: null, verifiedRead: true },
              {
                health,
                status,
                presence: Array.isArray(presence) ? (presence as SystemPresence[]) : null,
                configSnapshot,
              },
            );
          } catch (err) {
            const error = formatErrorMessage(err);
            const missingScopeErrorDetails = readMissingScopeError(err);
            settleProbe({
              ok: false,
              error,
              ...(missingScopeErrorDetails ? { missingScopeErrorDetails } : {}),
            });
          }
        })();
      },
    });

    if (opts.signal) {
      onAbort = () => {
        settleProbe({
          ok: false,
          error: "aborted",
        });
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });
      if (opts.signal.aborted) {
        onAbort();
      }
    }
    if (settled) {
      return;
    }

    armProbeTimer(() => {
      const error = connectError ? `connect failed: ${connectError}` : "timeout";
      settleProbe({
        ok: false,
        error,
      });
    });

    void startGatewayClientWhenEventLoopReady(client, {
      timeoutMs: initialProbeTimeoutMs,
      signal: startAbort.signal,
    })
      .then((readiness) => {
        if (settled || readiness.ready || readiness.aborted) {
          return;
        }
        settleProbe({
          ok: false,
          error: "timeout",
        });
      })
      .catch((err: unknown) => {
        if (settled) {
          return;
        }
        connectError = formatErrorMessage(err);
        settleProbe({
          ok: false,
          error: connectError,
        });
      });
  });
}
