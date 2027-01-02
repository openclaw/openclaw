import { randomUUID } from "node:crypto";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { helloSentSuppliedTokenAlone } from "../../packages/gateway-client/src/hello-auth-evidence.js";
import { startGatewayClientWhenEventLoopReady } from "../../packages/gateway-client/src/readiness.js";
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
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import type { DeviceAuthEntry } from "../shared/device-auth.js";
import { operatorScopeSatisfied, roleScopesAllow } from "../shared/operator-scope-compat.js";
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
  CallGatewayResponseOptions,
  GatewayCallBinding,
  GatewayRequestFunction,
} from "./call-options.js";
import { ensureGatewaySupportsRequiredFeatures } from "./call-required-features.js";
import {
  fitScopesToStoredDeviceGrant,
  resolveCliScopeRetry,
  resolveDefaultCliScopes,
} from "./call-scopes.js";
import { modelRunWaitOptions, resolveGatewayCallTimeout } from "./call-timeout.js";
import { isReadOnlyGatewayCliCall } from "./cli-read-policy.js";
import { cliGatewayTraceOptions } from "./cli-trace.js";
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
import { ADMIN_SCOPE, READ_SCOPE, type OperatorScope } from "./operator-scopes.js";
import {
  GatewayTransportError,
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

export async function isImplicitLocalGatewayTarget(
  opts: GatewayTargetClassificationOptions,
): Promise<boolean> {
  return (await resolveImplicitLocalGatewayConfig(opts)) !== undefined;
}

export async function prepareLocalGatewayRestartConnection() {
  const config = await resolveImplicitLocalGatewayConfig({});
  if (!config || resolveGatewayUrlOverride({}).url) {
    return undefined;
  }
  const localPortOverride = resolveGatewayPort(config);
  const auth = await resolveGatewayCredentialsWithSecretInputs({ config });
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

type BoundGatewayCall = {
  route: string;
  credential: string;
  deviceIdentity: NonNullable<
    Awaited<ReturnType<typeof resolveGatewayCallDeviceAuth>>["deviceIdentity"]
  >;
};
const boundGatewayCalls = new WeakMap<GatewayCallBinding, BoundGatewayCall>();
const helloBindings = new WeakMap<object, GatewayCallBinding>();

export function gatewayCallBindingFor(hello: object): GatewayCallBinding | undefined {
  return helloBindings.get(hello);
}
const BOUND_CALL_CHANGED = "Gateway sign-in changed between reads. Run the command again.";

async function callGatewayWithScopes<T = Record<string, unknown>>(
  input: CallGatewayResponseOptions<T>,
  scopes: OperatorScope[] | undefined,
  { localCliAbort = false, explicitScopes = false, preferRead = false } = {},
): Promise<T> {
  if (input.expectedSessionMutationTarget) {
    throw new Error("A bound session mutation target requires in-process Gateway dispatch.");
  }
  const context = await resolveGatewayCallContext(input);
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
  const bound = input.boundTo ? boundGatewayCalls.get(input.boundTo) : undefined;
  if (input.boundTo && !bound) {
    throw new Error(BOUND_CALL_CHANGED);
  }
  const bootstrap = await resolveGatewayClientBootstrap({
    ...gatewayCallBootstrapOptions(input, context),
    ...(bound ? { explicitAuth: { token: bound.credential } } : {}),
    skipImplicitAuth: useStoredDeviceAuth || input.skipImplicitAuth === true,
    ...(useStoredDeviceAuth
      ? {}
      : {
          overrideAuthErrorHint:
            "Fix: with --url, also pass --token or --password. In tools, pass gatewayToken.",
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
  const route = JSON.stringify([url, deviceAuthScope, bootstrap.tlsFingerprint]);
  if (bound && bound.route !== route) {
    throw new Error(BOUND_CALL_CHANGED);
  }
  const token = bound?.credential ?? (useStoredDeviceAuth ? undefined : bootstrap.auth.token);
  const password = bound || useStoredDeviceAuth ? undefined : bootstrap.auth.password;
  const resolvedAuth = resolveGatewayConnectionAuth({
    config: context.config,
    configSkipped: context.configSkipped,
    auth: { token, password },
  });
  const { clientOptions, omitDeviceIdentity, deviceIdentity } = await resolveGatewayCallDeviceAuth({
    opts: bound ? { ...input, deviceIdentity: bound.deviceIdentity } : input,
    url,
    authMode: resolvedAuth.mode,
    isImplicitLocalTarget: !urlOverrideSource && !context.isRemoteMode,
    token,
    password,
  });
  const opts = { ...input, ...clientOptions };
  let storedAuth: DeviceAuthEntry | null | undefined = bound
    ? { token: bound.credential, role: "operator", scopes: [], updatedAtMs: 0 }
    : opts.preparedDeviceAuth;
  if (useStoredDeviceAuth || (preferRead && deviceIdentity && !token && !password)) {
    storedAuth ??= await loadStoredOperatorDeviceAuthToken(
      deviceIdentity,
      deviceAuthScope,
      opts.sharedStateMode,
    );
    if (useStoredDeviceAuth && !storedAuth?.token && deviceAuthScope) {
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
    keepRequest: explicitScopes || useStoredDeviceAuth,
    sharedAuth: Boolean(token || password),
    loadGrant: async () =>
      storedAuth === undefined
        ? await loadStoredOperatorDeviceAuthToken(
            deviceIdentity,
            deviceAuthScope,
            opts.sharedStateMode,
          )
        : storedAuth,
  });
  const readGranted =
    preferRead &&
    (deviceIdentity
      ? !token &&
        !password &&
        Boolean(storedAuth?.token && operatorScopeSatisfied(READ_SCOPE, storedAuth.scopes))
      : omitDeviceIdentity);
  const effectiveScopes: OperatorScope[] | undefined =
    requestedStoredDeviceAuth && hasExplicitAuth && opts.requiredStoredDeviceAuthScopes
      ? opts.requiredStoredDeviceAuthScopes
      : useStoredDeviceAuth
        ? undefined
        : localCliAbort && omitDeviceIdentity && !deviceIdentity
          ? [ADMIN_SCOPE]
          : readGranted
            ? [READ_SCOPE]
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
    const { timeoutMs, startupTimeoutMs, safeTimerTimeoutMs } = resolveGatewayCallTimeout(
      input.timeoutMs,
      input.startupDeadlineMs,
    );
    let timer: NodeJS.Timeout | undefined;
    const refreshTimeout = () => timer?.refresh();
    const wait = modelRunWaitOptions(opts, safeTimerTimeoutMs, refreshTimeout);
    let responseWork: Promise<void> | undefined;
    const startAbort = new AbortController();
    let primaryRequestStarted = false;
    let suppressedPreHelloCleanCloses = 0;
    let connectionGeneration = 0;
    const cleanup = () => {
      startAbort.abort();
      opts.signal?.removeEventListener("abort", abortHandler);
      clearTimeout(timer);
      timer = undefined;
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
      traceRequest: opts.traceRequest,
      clientDisplayName: resolveGatewayClientDisplayName(opts),
      clientVersion: opts.clientVersion ?? VERSION,
      caps: [
        GATEWAY_CLIENT_CAPS.ULTRAFAST,
        GATEWAY_CLIENT_CAPS.QUESTION_FORM_MESSAGE,
        ...(opts.caps ?? []),
      ],
      ...wait.client,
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
        const admittedByDeviceToken = hello.auth?.method === "device-token";
        if (bound && !admittedByDeviceToken) {
          stop(new Error(BOUND_CALL_CHANGED));
          return;
        }
        const credential =
          hello.auth?.deviceToken ?? (helloSentSuppliedTokenAlone(hello) ? token : undefined);
        if (!bound && admittedByDeviceToken && credential && deviceIdentity) {
          const binding: GatewayCallBinding = { kind: "gateway-call-binding" };
          boundGatewayCalls.set(binding, { route, credential, deviceIdentity });
          helloBindings.set(hello, binding);
        }
        try {
          opts.onHelloOk?.(hello);
        } catch {}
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
            opts.assertDispatchCurrent?.();
            opts.onDispatch?.();
            primaryRequestStarted = true;
            const result = await client.request<T>(opts.method, opts.params, {
              expectFinal: opts.expectFinal,
              ...wait.request(hello.features?.events),
              signal: opts.signal,
            });
            if (opts.onResponse) {
              const onResponse = opts.onResponse;
              const request: GatewayRequestFunction = async (method, params, options) => {
                if (!client.connected) {
                  throw new GatewayTransportError({
                    kind: "closed",
                    connectionDetails,
                    requestDispatched: primaryRequestStarted,
                    message: "Gateway connection closed before the follow-up request",
                  });
                }
                return await client.request(method, params, options);
              };
              responseWork = Promise.resolve().then(() =>
                onResponse(request, startAbort.signal, result, refreshTimeout),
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
          stop(
            isGatewayUnreachableSocketError(info.connectError)
              ? createGatewayUnreachableTransportError({
                  cause: info.connectError,
                  connectionDetails,
                  requestDispatched: primaryRequestStarted,
                  matchesLocalGatewayConfig:
                    connectionDetails.urlSource === "local loopback" &&
                    context.config.gateway?.mode === "local" &&
                    (input.localPortOverride === undefined ||
                      input.localPortOverride === resolveGatewayPort(context.config)),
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
  opts: CallGatewayResponseOptions<T>,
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
  input: CallGatewayCliOptions<T>,
): Promise<T> {
  assertGatewayCliMessageContext(input.method);
  const signal =
    !input.signal &&
    !input.onAccepted &&
    !input.onSignalAbort &&
    !input.onResponse &&
    isReadOnlyGatewayCliCall(input.method, input.params)
      ? getAsyncWorkSignal()
      : undefined;
  const opts = { ...cliGatewayTraceOptions(), ...input, ...(signal ? { signal } : {}) };
  if (Array.isArray(input.scopes)) {
    return await callGatewayWithScopes(opts, input.scopes, { explicitScopes: true });
  }
  const scopes = await resolveDefaultCliScopes(input);
  if (input.method === "chat.abort" || input.method === "sessions.abort") {
    return await callGatewayWithScopes(opts, scopes, { localCliAbort: true });
  }
  if (input.method === "system-presence") {
    return await callGatewayWithScopes(opts, scopes, { preferRead: true });
  }
  return await callGatewayWithScopeEscalation(opts, scopes);
}

export async function callGatewayLeastPrivilege<T = Record<string, unknown>>(
  opts: CallGatewayResponseOptions<T>,
): Promise<T> {
  const { resolveLeastPrivilegeOperatorScopesForMethod } = await import("./method-scopes.js");
  const scopes = resolveLeastPrivilegeOperatorScopesForMethod(opts.method, opts.params);
  return await callGatewayWithScopeEscalation(opts, scopes);
}

export async function callGateway<T = Record<string, unknown>>(
  opts: CallGatewayOptions<T>,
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
