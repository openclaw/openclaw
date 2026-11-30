import { randomUUID } from "node:crypto";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { startGatewayClientWhenEventLoopReady } from "../../packages/gateway-client/src/readiness.js";
import { resolvePreauthHandshakeTimeoutMs } from "../../packages/gateway-client/src/timeouts.js";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import {
  ConnectErrorDetailCodes,
  readConnectErrorDetailCode,
} from "../../packages/gateway-protocol/src/connect-error-details.js";
import {
  MIN_CLIENT_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
} from "../../packages/gateway-protocol/src/version.js";
import {
  readGatewayDispatchConfig,
  readGatewayDispatchConfigWithShellEnvFallback,
} from "../config/gateway-dispatch-config.js";
import { resolveConfigPath, resolveGatewayPort, resolveStateDir } from "../config/paths.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createAbortError } from "../infra/abort-signal.js";
import { isVitestRuntimeEnv } from "../infra/env.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import type { DeviceAuthEntry } from "../shared/device-auth.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import { resolveSafeTimeoutDelayMs } from "../utils/timer-delay.js";
import { VERSION } from "../version.js";
import {
  GatewayCredentialsRequiredError,
  GatewayLocalBackendSharedAuthUnavailableError,
  GatewayStoredDeviceAuthUnavailableError,
  loadStoredOperatorDeviceAuthToken,
  resolveGatewayCallDeviceAuth,
  withEdgeAuthPairingHint,
} from "./call-device-auth.js";
import type {
  CallGatewayBaseOptions,
  CallGatewayCliOptions,
  CallGatewayOptions,
} from "./call-options.js";
import { ensureGatewaySupportsRequiredFeatures } from "./call-required-features.js";
import { fitScopesToStoredDeviceGrant, resolveCliScopeRetry } from "./call-scopes.js";
import { isReadOnlyGatewayCliCall } from "./cli-read-policy.js";
import {
  ensureExplicitGatewayAuth,
  GatewayExplicitAuthRequiredError,
  resolveGatewayClientBootstrap,
  resolveGatewayUrlOverride,
} from "./client-bootstrap.js";
import {
  GatewayClient,
  isGatewayConnectAssemblyError,
  type GatewayClientCloseInfo,
} from "./client.js";
import {
  buildGatewayConnectionDetailsWithResolvers,
  GATEWAY_PAIRING_APPROVAL_HINT,
  projectGatewayConnectionDetailsForDiagnostics,
  projectGatewayUrlForDiagnostics,
  type GatewayConnectionDetails,
} from "./connection-details.js";
import { resolveGatewayCredentialsWithSecretInputs } from "./credentials-secret-inputs.js";
import {
  isGatewaySecretRefUnavailableError,
  resolveExplicitGatewayAuth,
  trimToUndefined,
  type ExplicitGatewayAuth,
} from "./credentials.js";
import {
  gatewayEdgeAuthValueForTarget,
  normalizeEdgeAuthHeadersConfig,
  resolveEdgeAuthHeaders,
} from "./edge-auth.js";
import {
  canSkipGatewayConfigLoad,
  isExplicitGatewayConnection,
  resolveGatewayConnectionAuth,
} from "./explicit-connection-policy.js";
import { assertGatewayCliMessageContext } from "./operator-cli-message-input.js";
import { ADMIN_SCOPE, type OperatorScope } from "./operator-scopes.js";
import {
  type GatewayTransportErrorKind,
  createGatewayCloseTransportError,
  createGatewayTimeoutTransportError,
  isGatewayTransportError,
  createGatewayUnreachableTransportError,
  firstGatewayErrorLine,
  isGatewayUnreachableSocketError,
} from "./transport-error.js";
export type { GatewayConnectionDetails };
export {
  GatewayTransportError,
  isGatewayTransportError,
  type GatewayTransportErrorKind,
} from "./transport-error.js";

export type {
  CallGatewayCliOptions,
  CallGatewayOptions,
  GatewayRequestFunction,
} from "./call-options.js";

export { GatewayExplicitAuthRequiredError } from "./client-bootstrap.js";
export {
  GatewayCredentialsRequiredError,
  GatewayLocalBackendSharedAuthUnavailableError,
  GatewayStoredDeviceAuthUnavailableError,
} from "./call-device-auth.js";

export type GatewayTransportErrorJson = {
  ok: false;
  error: {
    type: "gateway_transport_error";
    kind: GatewayTransportErrorKind;
    message: string;
    code?: number;
    reason?: string;
    timeoutMs?: number;
  };
  gateway: {
    url: string;
    urlSource: string;
    bindDetail?: string;
    remoteFallbackNote?: string;
  };
};

export type GatewayClientRequestErrorJson = {
  ok: false;
  error: {
    type: "gateway_request_error";
    code: string;
    message: string;
    details?: unknown;
    retryable: boolean;
    retryAfterMs?: number;
  };
};

export type GatewayAuthErrorJson = {
  ok: false;
  error: {
    type: "gateway_credentials_required";
    message: string;
  };
};

export type GatewayProbeConnectionDetails = GatewayConnectionDetails & {
  tlsFingerprint?: string;
  preauthHandshakeTimeoutMs?: number;
};

export function formatGatewayTransportErrorJson(value: unknown): GatewayTransportErrorJson | null {
  if (!isGatewayTransportError(value)) {
    return null;
  }
  const connectionDetails = projectGatewayConnectionDetailsForDiagnostics(value.connectionDetails);
  return {
    ok: false,
    error: {
      type: "gateway_transport_error",
      kind: value.kind,
      // The message embeds the remote-controlled close reason, which can echo a
      // credential-bearing URL; redact both before they reach CLI JSON output.
      message: redactSensitiveUrlLikeString(firstGatewayErrorLine(value.message)),
      ...(value.code !== undefined ? { code: value.code } : {}),
      ...(value.reason !== undefined ? { reason: redactSensitiveUrlLikeString(value.reason) } : {}),
      ...(value.timeoutMs !== undefined ? { timeoutMs: value.timeoutMs } : {}),
    },
    gateway: {
      url: connectionDetails.url,
      urlSource: connectionDetails.urlSource,
      ...(connectionDetails.bindDetail ? { bindDetail: connectionDetails.bindDetail } : {}),
      ...(connectionDetails.remoteFallbackNote
        ? { remoteFallbackNote: connectionDetails.remoteFallbackNote }
        : {}),
    },
  };
}

export function formatGatewayClientRequestErrorJson(
  value: unknown,
): GatewayClientRequestErrorJson | null {
  if (!isGatewayClientRequestError(value)) {
    return null;
  }
  const requestError = value;
  return {
    ok: false,
    error: {
      type: "gateway_request_error",
      code: requestError.gatewayCode,
      message: requestError.message,
      ...(requestError.details !== undefined ? { details: requestError.details } : {}),
      retryable: requestError.retryable,
      ...(requestError.retryAfterMs !== undefined
        ? { retryAfterMs: requestError.retryAfterMs }
        : {}),
    },
  };
}

export function isGatewayClientRequestError(value: unknown): value is Error & {
  gatewayCode: string;
  details?: unknown;
  retryable: boolean;
  retryAfterMs?: number;
} {
  if (!(value instanceof Error) || value.name !== "GatewayClientRequestError") {
    return false;
  }
  const requestError = value as Error & {
    gatewayCode?: unknown;
    retryable?: unknown;
    retryAfterMs?: unknown;
  };
  if (
    typeof requestError.gatewayCode !== "string" ||
    requestError.gatewayCode.length === 0 ||
    requestError.message.length === 0 ||
    typeof requestError.retryable !== "boolean" ||
    (requestError.retryAfterMs !== undefined &&
      (typeof requestError.retryAfterMs !== "number" ||
        !Number.isInteger(requestError.retryAfterMs) ||
        requestError.retryAfterMs < 0))
  ) {
    return false;
  }
  return true;
}

/** Preserve machine-readable output for auth failures raised before transport startup. */
export function formatGatewayAuthErrorJson(value: unknown): GatewayAuthErrorJson | null {
  if (
    !isGatewayCredentialsRequiredError(value) &&
    !isGatewayExplicitAuthRequiredError(value) &&
    !isGatewaySecretRefUnavailableError(value)
  ) {
    return null;
  }
  return {
    ok: false,
    error: {
      type: "gateway_credentials_required",
      message: value.message,
    },
  };
}

export function isGatewayCredentialsRequiredError(
  value: unknown,
): value is GatewayCredentialsRequiredError {
  if (value instanceof GatewayCredentialsRequiredError) {
    return true;
  }
  if (!(value instanceof Error) || value.name !== "GatewayCredentialsRequiredError") {
    return false;
  }
  const candidate = value as Partial<GatewayCredentialsRequiredError>;
  return typeof candidate.method === "string" && typeof candidate.configPath === "string";
}

export function isGatewayExplicitAuthRequiredError(
  value: unknown,
): value is GatewayExplicitAuthRequiredError {
  return value instanceof Error && value.name === "GatewayExplicitAuthRequiredError";
}

// Gateway dispatch owns only connection, auth, TLS, and shell-env resolution.
// Loading the full runtime config here makes every RPC pay unrelated plugin/state startup costs.
async function loadGatewayConfig(): Promise<OpenClawConfig> {
  return getRuntimeConfigSnapshot() ?? (await readGatewayDispatchConfigWithShellEnvFallback());
}

async function stopGatewayClient(client: GatewayClient): Promise<void> {
  try {
    await client.stopAndWait({ timeoutMs: 1_000 });
  } catch {
    client.stop();
  }
}

function resolveGatewayClientDisplayName(opts: CallGatewayBaseOptions): string | undefined {
  if (opts.clientDisplayName) {
    return opts.clientDisplayName;
  }
  const clientName = opts.clientName ?? GATEWAY_CLIENT_NAMES.CLI;
  const mode = opts.mode ?? GATEWAY_CLIENT_MODES.CLI;
  if (mode !== GATEWAY_CLIENT_MODES.BACKEND && clientName !== GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT) {
    return undefined;
  }
  const method = opts.method.trim();
  return method ? `gateway:${method}` : "gateway:request";
}

/**
 * Load config for a fully flag-addressed connection. Config only supplies
 * gateway.remote.edgeAuth here, so an unreadable or invalid config degrades to
 * empty rather than blocking a connection the flags already describe.
 */
async function loadGatewayConfigForExplicitConnection(): Promise<OpenClawConfig> {
  try {
    return await loadGatewayConfig();
  } catch {
    return {};
  }
}

function resolveGatewayConfigPath(env: NodeJS.ProcessEnv): string {
  return resolveConfigPath(env, resolveStateDir(env));
}

export function buildGatewayConnectionDetails(
  options: Parameters<typeof buildGatewayConnectionDetailsWithResolvers>[0] = {},
): GatewayConnectionDetails {
  return buildGatewayConnectionDetailsWithResolvers(options, {
    getRuntimeConfig: readGatewayDispatchConfig,
    resolveConfigPath: resolveGatewayConfigPath,
    resolveGatewayPort,
  });
}

export type { ExplicitGatewayAuth } from "./credentials.js";

export { ensureExplicitGatewayAuth, resolveExplicitGatewayAuth };

type ResolvedGatewayCallContext = {
  config: OpenClawConfig;
  configSkipped: boolean;
  configPath: string;
  isRemoteMode: boolean;
  explicitAuth: ExplicitGatewayAuth;
};

export type GatewayTargetClassificationOptions = Pick<
  CallGatewayBaseOptions,
  "config" | "url" | "localPortOverride" | "ignoreEnvUrlOverride"
>;

function resolveGatewayCallTimeout(timeoutValue: unknown): {
  timeoutMs: number | null;
  startupTimeoutMs: number;
  safeTimerTimeoutMs: number;
} {
  const hasEnvHandshakeTimeout =
    Boolean(process.env.OPENCLAW_HANDSHAKE_TIMEOUT_MS) ||
    Boolean(isVitestRuntimeEnv() && process.env.OPENCLAW_TEST_HANDSHAKE_TIMEOUT_MS);
  const resolvedHandshakeTimeoutMs = hasEnvHandshakeTimeout
    ? resolvePreauthHandshakeTimeoutMs()
    : undefined;
  const defaultTimeoutMs =
    typeof resolvedHandshakeTimeoutMs === "number" && resolvedHandshakeTimeoutMs > 10_000
      ? resolvedHandshakeTimeoutMs
      : 10_000;
  const explicitTimeoutMs =
    typeof timeoutValue === "number" && Number.isFinite(timeoutValue) ? timeoutValue : undefined;
  const startupTimeoutMs = explicitTimeoutMs ?? defaultTimeoutMs;
  const timeoutMs = timeoutValue === null ? null : (explicitTimeoutMs ?? defaultTimeoutMs);
  const safeTimerTimeoutMs = resolveSafeTimeoutDelayMs(timeoutMs ?? startupTimeoutMs);
  return { timeoutMs, startupTimeoutMs, safeTimerTimeoutMs };
}

async function resolveGatewayCallContext(
  opts: CallGatewayBaseOptions,
): Promise<ResolvedGatewayCallContext> {
  const explicitAuth = resolveExplicitGatewayAuth({ token: opts.token, password: opts.password });
  const urlOverride = resolveGatewayUrlOverride({
    gatewayUrl: opts.url,
    env: process.env,
    ignoreEnvUrlOverride: opts.ignoreEnvUrlOverride,
    localPortOverride: opts.localPortOverride,
  }).url;
  const connection = {
    config: opts.config,
    urlOverride,
    explicitAuth,
  };
  const canSkipConfigLoad = canSkipGatewayConfigLoad(connection);
  const explicitConnection = isExplicitGatewayConnection(connection);
  const config =
    opts.config ??
    (canSkipConfigLoad
      ? {}
      : explicitConnection
        ? await loadGatewayConfigForExplicitConnection()
        : await loadGatewayConfig());
  const configPath = opts.configPath ?? resolveGatewayConfigPath(process.env);
  const isRemoteMode = opts.localPortOverride === undefined && config.gateway?.mode === "remote";
  return {
    config,
    configSkipped: canSkipConfigLoad,
    configPath,
    isRemoteMode,
    explicitAuth,
  };
}

async function resolveImplicitLocalGatewayConfig(
  opts: GatewayTargetClassificationOptions,
): Promise<OpenClawConfig | undefined> {
  const urlOverride = resolveGatewayUrlOverride({
    gatewayUrl: opts.url,
    env: process.env,
    ignoreEnvUrlOverride: opts.ignoreEnvUrlOverride,
    localPortOverride: opts.localPortOverride,
  });
  if (urlOverride.url) {
    return undefined;
  }
  const config = opts.config ?? (await loadGatewayConfig());
  return opts.localPortOverride !== undefined || config.gateway?.mode !== "remote"
    ? config
    : undefined;
}

/** Whether the caller selected the configured local Gateway without a URL override. */
export async function isImplicitLocalGatewayTarget(
  opts: GatewayTargetClassificationOptions,
): Promise<boolean> {
  return (await resolveImplicitLocalGatewayConfig(opts)) !== undefined;
}

/** Bind one local operation to its target and shared auth before a Gateway restart. */
export async function prepareLocalGatewayRestartConnection() {
  const config = await resolveImplicitLocalGatewayConfig({});
  // Reading config can populate OPENCLAW_GATEWAY_URL in the command environment.
  if (!config || resolveGatewayUrlOverride({}).url) {
    return undefined;
  }
  const localPortOverride = resolveGatewayPort(config);
  const auth = await resolveGatewayCredentialsWithSecretInputs({ config });
  // Keep local TLS and auth-mode inference without rereading config or shared auth on reconnect.
  return { config, localPortOverride, ...auth, skipImplicitAuth: true };
}

function gatewayCallBootstrapOptions(
  opts: Omit<CallGatewayBaseOptions, "method">,
  context: ResolvedGatewayCallContext,
) {
  return {
    config: context.config,
    gatewayUrl: opts.url,
    explicitAuth: context.explicitAuth,
    env: process.env,
    configPath: context.configPath,
    ignoreEnvUrlOverride:
      opts.localPortOverride !== undefined ||
      opts.ignoreEnvUrlOverride === true ||
      opts.serviceTargetUrl !== undefined,
    localPortOverride: opts.localPortOverride,
    explicitTlsFingerprint: opts.tlsFingerprint,
    buildConnectionDetails: buildGatewayConnectionDetails,
    ...(opts.serviceTargetUrl ? { serviceTargetUrl: opts.serviceTargetUrl } : {}),
  };
}

function ensureRemoteModeUrlConfigured(params: {
  context: ResolvedGatewayCallContext;
  urlOverrideSource?: "cli" | "env";
}): void {
  if (
    !params.context.isRemoteMode ||
    params.urlOverrideSource ||
    trimToUndefined(params.context.config.gateway?.remote?.url)
  ) {
    return;
  }
  throw new Error(
    [
      "gateway remote mode misconfigured: gateway.remote.url missing",
      `Config: ${params.context.configPath}`,
      "Fix: set gateway.remote.url, or set gateway.mode=local.",
    ].join("\n"),
  );
}

export { resolveGatewayCredentialsWithSecretInputs };

function createGatewayRequestAbortError(method: string): Error {
  return createAbortError(`gateway request aborted for ${method}`);
}

function isRequiredAgentRuntimeIdentityConnectError(err: Error): boolean {
  return err.message.includes(
    "gateway rejected required agent runtime identity auth field; refusing to retry without it",
  );
}

function isAllowlistedGatewayConnectRequestError(err: Error): boolean {
  if (err.name !== "GatewayClientRequestError") {
    return false;
  }
  return (
    readConnectErrorDetailCode((err as Error & { details?: unknown }).details) ===
    ConnectErrorDetailCodes.AUTH_RATE_LIMITED
  );
}

async function callGatewayWithScopes<T = Record<string, unknown>>(
  input: CallGatewayBaseOptions,
  scopes: OperatorScope[] | undefined,
  { localCliAbort = false, explicitScopes = false } = {},
): Promise<T> {
  const context = await resolveGatewayCallContext(input);
  const { timeoutMs, startupTimeoutMs, safeTimerTimeoutMs } = resolveGatewayCallTimeout(
    input.timeoutMs,
  );
  const urlOverrideSource = resolveGatewayUrlOverride({
    gatewayUrl: input.url,
    env: process.env,
    ignoreEnvUrlOverride: input.ignoreEnvUrlOverride,
    localPortOverride: input.localPortOverride,
  }).source;
  if (input.requireLocalBackendSharedAuth && (urlOverrideSource || context.isRemoteMode)) {
    throw new GatewayLocalBackendSharedAuthUnavailableError(
      "local backend shared auth is limited to the configured local gateway",
    );
  }
  const requestedStoredDeviceAuth = input.useStoredDeviceAuth === true;
  const hasExplicitAuth = Boolean(context.explicitAuth.token || context.explicitAuth.password);
  const useStoredDeviceAuth = requestedStoredDeviceAuth && !hasExplicitAuth;
  const bootstrap = await resolveGatewayClientBootstrap({
    ...gatewayCallBootstrapOptions(input, context),
    skipImplicitAuth: useStoredDeviceAuth || input.skipImplicitAuth === true,
    ...(useStoredDeviceAuth
      ? {}
      : {
          overrideAuthErrorHint:
            "Fix: pass --token or --password with --url (or gatewayToken in tools).",
        }),
  });
  ensureRemoteModeUrlConfigured({
    context,
    urlOverrideSource: bootstrap.urlOverrideSource,
  });
  const connectionDetails = bootstrap.connectionDetails;
  const url = bootstrap.url;
  if (input.expectUrl !== undefined && url !== input.expectUrl) {
    throw new Error("Gateway destination changed. Refresh the selected Gateway before retrying.");
  }
  const deviceAuthScope = bootstrap.deviceAuthScope;
  const token = useStoredDeviceAuth ? undefined : bootstrap.auth.token;
  const password = useStoredDeviceAuth ? undefined : bootstrap.auth.password;
  // Configured servers retain their inferred mode; config-free ad-hoc targets
  // use only bootstrap-selected credentials, never unrelated ambient secrets.
  const resolvedAuth = resolveGatewayConnectionAuth({
    config: context.config,
    configSkipped: context.configSkipped,
    auth: { token, password },
  });
  const { clientOptions, omitDeviceIdentity, deviceIdentity } = await resolveGatewayCallDeviceAuth({
    opts: input,
    url,
    authMode: resolvedAuth.mode,
    isImplicitLocalTarget: !urlOverrideSource && !context.isRemoteMode,
    token,
    password,
  });
  // Authentication metadata must not change the CLI-selected scopes or dispatch checks.
  const opts = { ...input, ...clientOptions };
  let storedAuth: DeviceAuthEntry | null | undefined = opts.preparedDeviceAuth;
  if (useStoredDeviceAuth) {
    storedAuth ??= await loadStoredOperatorDeviceAuthToken(
      deviceIdentity,
      deviceAuthScope,
      opts.sharedStateMode,
    );
    if (!storedAuth?.token && deviceAuthScope) {
      throw new GatewayStoredDeviceAuthUnavailableError(
        [
          "No stored device auth for this gateway origin.",
          `Run \`openclaw tui${bootstrap.sshTunnel ? "" : ` --url ${projectGatewayUrlForDiagnostics(url)}`}\` to send a pairing request.`,
          GATEWAY_PAIRING_APPROVAL_HINT,
        ].join("\n"),
      );
    }
  }
  const tlsFingerprint = bootstrap.tlsFingerprint;
  const edgeAuthHeaders = await resolveEdgeAuthHeaders({
    config: context.config,
    value: normalizeEdgeAuthHeadersConfig(
      gatewayEdgeAuthValueForTarget({ config: context.config, targetUrl: url }),
    ),
    targetUrl: url,
    env: process.env,
  });
  if (useStoredDeviceAuth) {
    if (!storedAuth?.token) {
      throw new GatewayCredentialsRequiredError({
        method: opts.method,
        configPath: context.configPath,
      });
    }
    if (
      Array.isArray(opts.requiredStoredDeviceAuthScopes) &&
      !roleScopesAllow({
        role: "operator",
        requestedScopes: opts.requiredStoredDeviceAuthScopes,
        allowedScopes: storedAuth.scopes,
      })
    ) {
      throw new GatewayStoredDeviceAuthUnavailableError(
        "stored device auth does not grant the required operator scopes",
      );
    }
  }
  if (
    (resolvedAuth.mode === "token" || resolvedAuth.mode === "password") &&
    !token &&
    !password &&
    // gateway.remote.edgeAuth authenticates at the proxy; first connects then pair.
    !(opts.approvalRuntimeToken || resolvedAuth.allowTailscale || edgeAuthHeaders)
  ) {
    const availableAuth =
      storedAuth === undefined
        ? await loadStoredOperatorDeviceAuthToken(
            deviceIdentity,
            deviceAuthScope,
            opts.sharedStateMode,
          )
        : storedAuth;
    if (!availableAuth?.token) {
      throw new GatewayCredentialsRequiredError({
        method: opts.method,
        configPath: context.configPath,
      });
    }
  }
  const requestScopes = await fitScopesToStoredDeviceGrant({
    opts,
    scopes,
    keepRequest: explicitScopes || useStoredDeviceAuth || Boolean(token || password),
    loadGrant: async () =>
      storedAuth ??
      (await loadStoredOperatorDeviceAuthToken(
        deviceIdentity,
        deviceAuthScope,
        opts.sharedStateMode,
      )),
  });
  // A one-shot shared-auth CLI connection cannot match an earlier run's owner.
  // Request admin authority for cancellation; the Gateway still validates it.
  const effectiveScopes: OperatorScope[] | undefined =
    requestedStoredDeviceAuth && hasExplicitAuth && opts.requiredStoredDeviceAuthScopes
      ? opts.requiredStoredDeviceAuthScopes
      : useStoredDeviceAuth
        ? undefined
        : localCliAbort && omitDeviceIdentity && !deviceIdentity
          ? [ADMIN_SCOPE]
          : requestScopes;
  const surfaceGatewayClientRequestErrors =
    useStoredDeviceAuth ||
    opts.requireLocalBackendSharedAuth === true ||
    Boolean(opts.agentRuntimeIdentityToken);
  return await new Promise<T>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(createGatewayRequestAbortError(opts.method));
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let responseWork: Promise<void> | undefined;
    const startAbort = new AbortController();
    let primaryRequestStarted = false;
    let suppressedPreHelloCleanCloses = 0;
    let connectionGeneration = 0;
    const cleanup = () => {
      startAbort.abort();
      opts.signal?.removeEventListener("abort", abortHandler);
      clearTimeout(timer);
    };
    const stopClientThenSettle = (err?: Error, value?: T) => {
      const complete = () => {
        if (err) {
          reject(err);
        } else {
          resolve(value as T);
        }
      };
      const response = responseWork;
      const stopped = stopGatewayClient(client);
      if (response) {
        void Promise.allSettled([stopped, response]).then(complete);
      } else {
        void stopped.then(complete, complete);
      }
    };
    const stop = (err?: Error, value?: T) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      stopClientThenSettle(err, value);
    };
    const abortHandler = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const err = createGatewayRequestAbortError(opts.method);
      const stopAfterAbortHook = () => stopClientThenSettle(err);
      if (!opts.onSignalAbort || !primaryRequestStarted) {
        stopAfterAbortHook();
        return;
      }
      void Promise.resolve()
        .then(() => opts.onSignalAbort?.(client.request.bind(client)))
        .catch(() => {})
        .finally(stopAfterAbortHook);
    };
    opts.signal?.addEventListener("abort", abortHandler, { once: true });

    const client: GatewayClient = new GatewayClient({
      url,
      sshTunnel: bootstrap.sshTunnel,
      token,
      password,
      edgeAuthHeaders,
      tlsFingerprint,
      preauthHandshakeTimeoutMs: opts.preauthHandshakeTimeoutMs,
      assertConnectionCurrent: opts.assertConnectionCurrent,
      instanceId: opts.instanceId ?? randomUUID(),
      clientName: opts.clientName ?? GATEWAY_CLIENT_NAMES.CLI,
      clientDisplayName: resolveGatewayClientDisplayName(opts),
      clientVersion: opts.clientVersion ?? VERSION,
      caps: [
        GATEWAY_CLIENT_CAPS.ULTRAFAST,
        GATEWAY_CLIENT_CAPS.QUESTION_FORM_MESSAGE,
        ...(opts.caps ?? []),
      ],
      onEvent: opts.onEvent,
      platform: opts.platform,
      mode: opts.mode ?? GATEWAY_CLIENT_MODES.CLI,
      ...(opts.approvalRuntimeToken ? { approvalRuntimeToken: opts.approvalRuntimeToken } : {}),
      ...(opts.agentRuntimeIdentityToken
        ? { agentRuntimeIdentityToken: opts.agentRuntimeIdentityToken }
        : {}),
      role: "operator",
      ...(Array.isArray(effectiveScopes) ? { scopes: effectiveScopes } : {}),
      deviceIdentity,
      ...(deviceAuthScope ? { deviceAuthScope } : {}),
      ...(storedAuth ? { preparedDeviceAuth: storedAuth } : {}),
      ...(opts.sharedStateMode ? { sharedStateMode: opts.sharedStateMode } : {}),
      minProtocol: opts.minProtocol ?? MIN_CLIENT_PROTOCOL_VERSION,
      maxProtocol: opts.maxProtocol ?? PROTOCOL_VERSION,
      onHelloOk: (hello) => {
        const dispatchGeneration = ++connectionGeneration;
        if (timeoutMs === null && timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        try {
          opts.onHelloOk?.(hello);
        } catch {}
        // An observer may cancel after inspecting hello, before any RPC is sent.
        if (settled) {
          return;
        }
        void (async () => {
          try {
            ensureGatewaySupportsRequiredFeatures({
              kind: "method",
              required: Array.isArray(opts.requiredMethods) ? opts.requiredMethods : [],
              supported: Array.isArray(hello.features?.methods) ? hello.features.methods : [],
              attemptedMethod: opts.method,
            });
            ensureGatewaySupportsRequiredFeatures({
              kind: "capability",
              required: opts.requiredCapabilities,
              supported: hello.features?.capabilities,
              attemptedMethod: opts.method,
            });
            if (opts.prepareDispatchCurrent) {
              await opts.prepareDispatchCurrent();
            }
            if (settled || opts.signal?.aborted || dispatchGeneration !== connectionGeneration) {
              return;
            }
            // This check must stay synchronous with request -> ws.send. Moving
            // an await into that chain requires moving enforcement to the send owner.
            opts.assertDispatchCurrent?.();
            primaryRequestStarted = true;
            const result = await client.request<T>(opts.method, opts.params, {
              expectFinal: opts.expectFinal,
              timeoutMs: opts.timeoutMs,
              signal: opts.signal,
              onAccepted: opts.onAccepted,
            });
            if (opts.onResponse) {
              const onResponse = opts.onResponse;
              responseWork = Promise.resolve().then(() =>
                onResponse(client.request.bind(client), startAbort.signal, result),
              );
              await responseWork;
            }
            stop(undefined, result);
          } catch (err) {
            if (settled || dispatchGeneration !== connectionGeneration) {
              return;
            }
            stop(withEdgeAuthPairingHint(err as Error, edgeAuthHeaders, deviceIdentity, opts.url));
          }
        })();
      },
      onClose: (code, reason, info?: GatewayClientCloseInfo) => {
        connectionGeneration += 1;
        if (settled) {
          return;
        }
        if (info?.connectError) {
          // Raw socket failures (ECONNREFUSED and friends) otherwise reach the
          // operator as a bare Node error with no next step.
          stop(
            isGatewayUnreachableSocketError(info.connectError)
              ? createGatewayUnreachableTransportError({
                  cause: info.connectError,
                  connectionDetails,
                })
              : info.connectError,
          );
          return;
        }
        if (
          !primaryRequestStarted &&
          info?.transientPreHelloCleanClose === true &&
          suppressedPreHelloCleanCloses < 1
        ) {
          suppressedPreHelloCleanCloses += 1;
          return;
        }
        stop(
          createGatewayCloseTransportError({
            code,
            reason,
            connectionDetails,
            requestDispatched: primaryRequestStarted,
          }),
        );
      },
      onConnectError: (err) => {
        const gatewayClientRequestError = err.name === "GatewayClientRequestError";
        const isAgentRuntimeIdentityConnectError =
          Boolean(opts.agentRuntimeIdentityToken) &&
          isRequiredAgentRuntimeIdentityConnectError(err);
        const shouldSurface =
          isGatewayConnectAssemblyError(err) ||
          isAgentRuntimeIdentityConnectError ||
          isAllowlistedGatewayConnectRequestError(err) ||
          (surfaceGatewayClientRequestErrors && gatewayClientRequestError);
        if (settled || !shouldSurface) {
          return;
        }
        stop(err);
      },
    });

    const wrapperTimeoutMs = timeoutMs ?? startupTimeoutMs;
    timer = setTimeout(() => {
      stop(
        createGatewayTimeoutTransportError({
          timeoutMs: wrapperTimeoutMs,
          connectionDetails,
          requestDispatched: primaryRequestStarted,
        }),
      );
    }, safeTimerTimeoutMs);

    void startGatewayClientWhenEventLoopReady(client, {
      timeoutMs: safeTimerTimeoutMs,
      signal: startAbort.signal,
    })
      .then((readiness) => {
        if (settled || readiness.ready || readiness.aborted) {
          return;
        }
        stop(
          createGatewayTimeoutTransportError({
            timeoutMs: startupTimeoutMs,
            connectionDetails,
            requestDispatched: false,
          }),
        );
      })
      .catch((err: unknown) => {
        if (settled) {
          return;
        }
        stop(err instanceof Error ? err : new Error(String(err)));
      });
  });
}

export async function buildGatewayProbeConnectionDetails(
  opts: Pick<
    CallGatewayBaseOptions,
    | "config"
    | "configPath"
    | "ignoreEnvUrlOverride"
    | "localPortOverride"
    | "password"
    | "serviceTargetUrl"
    | "tlsFingerprint"
    | "token"
    | "url"
  > = {},
): Promise<GatewayProbeConnectionDetails> {
  const callOpts = {
    ...opts,
    method: "status",
  } satisfies CallGatewayBaseOptions;
  const context = await resolveGatewayCallContext(callOpts);
  const bootstrap = await resolveGatewayClientBootstrap({
    ...gatewayCallBootstrapOptions(opts, context),
    skipImplicitAuth: true,
  });
  ensureRemoteModeUrlConfigured({
    context,
    urlOverrideSource: bootstrap.urlOverrideSource,
  });
  return {
    ...bootstrap.connectionDetails,
    ...(bootstrap.tlsFingerprint ? { tlsFingerprint: bootstrap.tlsFingerprint } : {}),
  };
}

async function callGatewayWithScopeEscalation<T>(
  opts: CallGatewayBaseOptions,
  scopes: OperatorScope[],
): Promise<T> {
  try {
    return await callGatewayWithScopes<T>(opts, scopes);
  } catch (error) {
    const retry = await resolveCliScopeRetry({ opts, scopes, error });
    if (!retry) {
      throw error;
    }
    return await callGatewayWithScopes<T>(retry.opts, retry.scopes);
  }
}

export async function callGatewayCli<T = Record<string, unknown>>(
  input: CallGatewayCliOptions,
): Promise<T> {
  assertGatewayCliMessageContext(input.method, input.params);
  // Only finite read calls borrow the command lifetime. Explicit signals and
  // multi-request/stream owners keep their existing cancellation contracts.
  const signal =
    !input.signal &&
    !input.onAccepted &&
    !input.onSignalAbort &&
    !input.onResponse &&
    isReadOnlyGatewayCliCall(input.method, input.params)
      ? getAsyncWorkSignal()
      : undefined;
  const opts = signal ? { ...input, signal } : input;
  if (Array.isArray(input.scopes)) {
    return await callGatewayWithScopes(opts, input.scopes, { explicitScopes: true });
  }
  const {
    CLI_DEFAULT_OPERATOR_SCOPES,
    isGatewayMethodClassified,
    resolveLeastPrivilegeOperatorScopesForMethod,
  } = await import("./method-scopes.js");
  const scopes = isGatewayMethodClassified(input.method)
    ? resolveLeastPrivilegeOperatorScopesForMethod(input.method, input.params)
    : CLI_DEFAULT_OPERATOR_SCOPES;
  if (input.method === "chat.abort" || input.method === "sessions.abort") {
    return await callGatewayWithScopes(opts, scopes, { localCliAbort: true });
  }
  return await callGatewayWithScopeEscalation(opts, scopes);
}

export async function callGatewayLeastPrivilege<T = Record<string, unknown>>(
  opts: CallGatewayBaseOptions,
): Promise<T> {
  const { resolveLeastPrivilegeOperatorScopesForMethod } = await import("./method-scopes.js");
  const scopes = resolveLeastPrivilegeOperatorScopesForMethod(opts.method, opts.params);
  return await callGatewayWithScopeEscalation(opts, scopes);
}

export async function callGateway<T = Record<string, unknown>>(
  opts: CallGatewayOptions,
): Promise<T> {
  const callerMode = opts.mode ?? GATEWAY_CLIENT_MODES.BACKEND;
  const callerName = opts.clientName ?? GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT;
  if (callerMode === GATEWAY_CLIENT_MODES.CLI || callerName === GATEWAY_CLIENT_NAMES.CLI) {
    return await callGatewayCli(opts);
  }
  const input = { ...opts, mode: callerMode, clientName: callerName };
  return Array.isArray(opts.scopes)
    ? await callGatewayWithScopes(input, opts.scopes, { explicitScopes: true })
    : await callGatewayLeastPrivilege(input);
}

export function randomIdempotencyKey() {
  return randomUUID();
}
/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */
