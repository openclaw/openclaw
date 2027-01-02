import { randomUUID } from "node:crypto";
import * as dns from "node:dns";
import type { TelegramNetworkConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  collectErrorGraphCandidates,
  extractErrorCode,
  formatErrorMessage,
} from "openclaw/plugin-sdk/error-runtime";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import {
  createHttp1EnvHttpProxyAgent,
  createHttp1ProxyAgent,
  createPinnedLookup,
  getProxyUrlFromFetch,
  hasEnvHttpProxyAgentConfigured,
  makeProxyFetch,
  matchesNoProxy,
  resolveEnvHttpProxyAgentOptions,
  resolveFetch,
  type PinnedDispatcherPolicy,
} from "openclaw/plugin-sdk/fetch-runtime";
import {
  isFutureDateTimestampMs,
  resolveExpiresAtMsFromDurationMs,
} from "openclaw/plugin-sdk/number-runtime";
import type {
  captureHttpExchangeAsync,
  resolveEffectiveDebugProxyUrl,
} from "openclaw/plugin-sdk/proxy-capture";
import { resolveRequestUrl } from "openclaw/plugin-sdk/request-url";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { Agent, fetch as undiciFetch } from "undici/index.js";
import { extractTelegramApiMethod } from "./api-root.js";
import {
  TELEGRAM_DISPATCHER_PIPELINING,
  telegramAgentPoolOptions,
} from "./dispatcher-pool-options.js";
import {
  resolveTelegramAutoSelectFamilyDecision,
  resolveTelegramDnsResultOrderDecision,
  TELEGRAM_DNS_RESULT_ORDER_ENV,
} from "./network-config.js";
import { isSafeToRetrySendError, TelegramRequestNotStartedError } from "./network-errors.js";
import {
  assertTelegramRequestAuthority,
  bindTelegramTransportAuthority,
  findTelegramRequestAuthorityError,
  getTelegramRequestAuthority,
  markTelegramRequestAmbiguousAttempt,
} from "./request-authority.js";

export { normalizeTelegramApiRoot as resolveTelegramApiBase } from "./api-root.js";

const log = createSubsystemLogger("telegram/network");

const TELEGRAM_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 300;
const TELEGRAM_API_HOSTNAME = "api.telegram.org";
const TELEGRAM_FALLBACK_IPS: readonly string[] = ["149.154.167.220"];

const TELEGRAM_STICKY_FALLBACK_PRIMARY_PROBE_SUCCESS_THRESHOLD = 5;
const TELEGRAM_TRANSPORT_ATTEMPT_FAILURE_THRESHOLD = 5;
const TELEGRAM_TRANSPORT_ATTEMPT_INITIAL_COOLDOWN_MS = 10_000;
const TELEGRAM_TRANSPORT_ATTEMPT_MAX_COOLDOWN_MS = 60_000;

type RequestInitWithDispatcher = RequestInit & {
  dispatcher?: unknown;
};

type TelegramDispatcher =
  | Agent
  | ReturnType<typeof createHttp1EnvHttpProxyAgent>
  | ReturnType<typeof createHttp1ProxyAgent>;

type TelegramDispatcherMode = "direct" | "env-proxy" | "explicit-proxy";

type TelegramDispatcherAttempt = {
  dispatcherPolicy?: PinnedDispatcherPolicy;
};

type TelegramTransportAttempt = {
  createDispatcher: (freshConnection?: boolean) => TelegramDispatcher;
  exportAttempt: TelegramDispatcherAttempt;
  logLevel?: "debug" | "warn";
  logMessage?: string;
};

type TelegramTransportAttemptHealth = {
  consecutiveFailures: number;
  cooldownMs: number;
  unhealthyUntilMs: number;
};

type TelegramDnsResultOrder = ReturnType<typeof resolveTelegramDnsResultOrderDecision>["value"];

type LookupCallback =
  | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void)
  | ((err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void);

type LookupOptions = (dns.LookupOneOptions | dns.LookupAllOptions) & {
  order?: TelegramDnsResultOrder;
  verbatim?: boolean;
};

type LookupFunction = (
  hostname: string,
  options: number | dns.LookupOneOptions | dns.LookupAllOptions | undefined,
  callback: LookupCallback,
) => void;

const FALLBACK_RETRY_ERROR_CODES = [
  "ETIMEDOUT",
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
] as const;

function createDnsResultOrderLookup(order: TelegramDnsResultOrder): LookupFunction {
  // SAFETY: Node's dns.lookup accepts (hostname, options object, callback); this wrapper calls only that form.
  const lookup = dns.lookup as unknown as (
    hostname: string,
    options: LookupOptions,
    callback: LookupCallback,
  ) => void;
  return (hostname, options, callback) => {
    const baseOptions = typeof options === "number" ? { family: options } : options;
    lookup(hostname, { ...baseOptions, order, verbatim: order === "verbatim" }, callback);
  };
}

const TELEGRAM_KEEPALIVE_INITIAL_DELAY_MS = 30_000;

function resolveTelegramDispatcherPolicy(params: {
  autoSelectFamily: boolean;
  dnsResultOrder: TelegramDnsResultOrder;
  useEnvProxy: boolean;
  forceIpv4: boolean;
  proxyUrl?: string;
}): PinnedDispatcherPolicy {
  const connect = {
    keepAlive: true,
    keepAliveInitialDelay: TELEGRAM_KEEPALIVE_INITIAL_DELAY_MS,
    ...(params.forceIpv4
      ? { family: 4, autoSelectFamily: false }
      : {
          autoSelectFamily: params.autoSelectFamily,
          autoSelectFamilyAttemptTimeout: TELEGRAM_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS,
        }),
    lookup: createDnsResultOrderLookup(params.dnsResultOrder),
  };
  const explicitProxyUrl = params.proxyUrl?.trim();
  if (explicitProxyUrl) {
    return {
      mode: "explicit-proxy",
      proxyUrl: explicitProxyUrl,
      allowPrivateProxy: true,
      proxyTls: connect,
    };
  }
  return {
    mode: params.useEnvProxy ? "env-proxy" : "direct",
    connect,
  };
}

function withPinnedLookup(
  options: Record<string, unknown> | undefined,
  pinnedHostname: PinnedDispatcherPolicy["pinnedHostname"],
): Record<string, unknown> | undefined {
  if (!pinnedHostname) {
    return options ? { ...options } : undefined;
  }
  const lookup = createPinnedLookup({
    hostname: pinnedHostname.hostname,
    addresses: [...pinnedHostname.addresses],
    fallback: dns.lookup,
  });
  return { ...options, lookup };
}

function createTelegramDispatcher(
  policy: PinnedDispatcherPolicy,
  pipelining: 0 | 1 = TELEGRAM_DISPATCHER_PIPELINING,
): {
  dispatcher: TelegramDispatcher;
  mode: TelegramDispatcherMode;
  effectivePolicy: PinnedDispatcherPolicy;
} {
  const poolOptions = telegramAgentPoolOptions(pipelining);
  let dispatcher: TelegramDispatcher;

  if (policy.mode === "explicit-proxy") {
    const requestTlsOptions = withPinnedLookup(policy.proxyTls, policy.pinnedHostname);
    const proxyOptions = {
      uri: policy.proxyUrl,
      ...poolOptions,
      ...(requestTlsOptions ? { requestTls: requestTlsOptions } : {}),
    } satisfies Parameters<typeof createHttp1ProxyAgent>[0];
    try {
      dispatcher = createHttp1ProxyAgent(proxyOptions);
    } catch (err) {
      const reason = formatErrorMessage(err);
      throw new Error(`explicit proxy dispatcher init failed: ${reason}`, { cause: err });
    }
  } else {
    const connectOptions = withPinnedLookup(policy.connect, policy.pinnedHostname);
    const directOptions = {
      ...poolOptions,
      ...(connectOptions ? { connect: connectOptions } : {}),
    };
    if (policy.mode === "direct") {
      dispatcher = new Agent(directOptions);
      return { dispatcher, mode: policy.mode, effectivePolicy: policy };
    }
    const proxyTlsOptions = withPinnedLookup(policy.proxyTls, policy.pinnedHostname);
    const proxyOptions = {
      ...directOptions,
      ...resolveEnvHttpProxyAgentOptions(),
      ...(proxyTlsOptions ? { proxyTls: proxyTlsOptions } : {}),
    } satisfies Parameters<typeof createHttp1EnvHttpProxyAgent>[0];
    try {
      dispatcher = createHttp1EnvHttpProxyAgent(proxyOptions);
    } catch (err) {
      log.warn(
        `env proxy dispatcher init failed; falling back to direct dispatcher: ${formatErrorMessage(err)}`,
      );
      const directPolicy: PinnedDispatcherPolicy = {
        mode: "direct",
        ...(connectOptions ? { connect: connectOptions } : {}),
      };
      return createTelegramDispatcher(directPolicy, pipelining);
    }
  }
  return { dispatcher, mode: policy.mode, effectivePolicy: policy };
}

function resolveWrappedFetch(fetchImpl: typeof fetch): typeof fetch {
  return resolveFetch(fetchImpl) ?? fetchImpl;
}

function collectErrorCodes(err: unknown): Set<string> {
  const codes = new Set<string>();
  for (const current of collectErrorGraphCandidates(err, (candidate) => [
    candidate.cause,
    ...(Array.isArray(candidate.errors) ? candidate.errors : []),
  ])) {
    if (current && typeof current === "object") {
      // SAFETY: current is a non-null object, and code stays unknown until the string check below.
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string" && code.trim()) {
        codes.add(code.trim().toUpperCase());
      }
    }
  }

  return codes;
}

function formatErrorCodes(err: unknown): string {
  const codes = [...collectErrorCodes(err)];
  return codes.length > 0 ? codes.join(",") : "none";
}

export function shouldRetryTelegramTransportFallback(err: unknown): boolean {
  if (findTelegramRequestAuthorityError(err)) {
    return false;
  }
  const message =
    err && typeof err === "object" && "message" in err
      ? normalizeLowercaseStringOrEmpty(String(err.message))
      : "";
  const codes = collectErrorCodes(err);
  return (
    FALLBACK_RETRY_ERROR_CODES.some((code) => codes.has(code)) ||
    (message.includes("fetch failed") && codes.size === 0)
  );
}

const DOWNLOAD_CONNECTION_RESET_CODES = ["ECONNRESET", "EPIPE", "ECONNREFUSED", "UND_ERR_SOCKET"];
const DOWNLOAD_TIMEOUT_OR_ABORT_CODES = [
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_ABORTED",
  "ABORT_ERR",
];

/** True when a file download died on a reset socket rather than a timeout or abort. */
export function isTelegramDownloadConnectionReset(err: unknown): boolean {
  if (findTelegramRequestAuthorityError(err)) {
    return false;
  }
  const codes = collectErrorCodes(err);
  return (
    DOWNLOAD_CONNECTION_RESET_CODES.some((code) => codes.has(code)) &&
    !DOWNLOAD_TIMEOUT_OR_ABORT_CODES.some((code) => codes.has(code))
  );
}

const UNDICI_PROXY_TUNNEL_REJECTED_RE = /^Proxy response \((\d{3})\) !== 200 when HTTP Tunneling$/;
const UNDICI_PROXY_CONNECTION_ERROR_CODE = "UND_ERR_PRX_CONN";

function describeProxyTunnelFailure(
  mode: TelegramDispatcherMode | undefined,
  err: unknown,
): string | undefined {
  if (mode !== "explicit-proxy" && mode !== "env-proxy") {
    return undefined;
  }
  for (const candidate of collectErrorGraphCandidates(err, (current) => [
    current.cause,
    ...(Array.isArray(current.errors) ? current.errors : []),
  ])) {
    const code = extractErrorCode(candidate);
    if (code === UNDICI_PROXY_CONNECTION_ERROR_CODE) {
      return "proxy connection failed while opening the tunnel";
    }
    if (code !== "UND_ERR_ABORTED" || !candidate || typeof candidate !== "object") {
      continue;
    }
    const message = "message" in candidate ? candidate.message : undefined;
    const rejected =
      typeof message === "string" ? UNDICI_PROXY_TUNNEL_REJECTED_RE.exec(message) : null;
    if (rejected) {
      return `proxy answered CONNECT with ${rejected[1]}`;
    }
  }
  return undefined;
}

export type TelegramTransport = {
  fetch: typeof fetch;
  sourceFetch: typeof fetch;
  dispatcherAttempts?: TelegramDispatcherAttempt[];
  forceFallback?: (reason: string, err?: unknown) => boolean;
  close(): Promise<void>;
};

export type TelegramDebugProxyCapture = {
  captureHttpExchangeAsync: typeof captureHttpExchangeAsync;
  resolveEffectiveDebugProxyUrl: typeof resolveEffectiveDebugProxyUrl;
};

export function createTelegramTransport(
  proxyFetch?: typeof fetch,
  options?: { network?: TelegramNetworkConfig; debugProxyCapture?: TelegramDebugProxyCapture },
): TelegramTransport {
  const debugProxyCapture = options?.debugProxyCapture;
  const autoSelectDecision = resolveTelegramAutoSelectFamilyDecision({
    network: options?.network,
  });
  const dnsDecision = resolveTelegramDnsResultOrderDecision({
    network: options?.network,
  });
  const effectiveProxyFetch =
    proxyFetch ??
    (() => {
      const debugProxyUrl = debugProxyCapture?.resolveEffectiveDebugProxyUrl(undefined);
      return debugProxyUrl ? makeProxyFetch(debugProxyUrl) : undefined;
    })();
  const explicitProxyUrl = effectiveProxyFetch
    ? getProxyUrlFromFetch(effectiveProxyFetch)
    : undefined;
  const hasEnvProxy = !explicitProxyUrl && hasEnvHttpProxyAgentConfigured();
  const managedProxyUrl =
    !effectiveProxyFetch && !hasEnvProxy
      ? process.env.OPENCLAW_PROXY_URL?.trim() || undefined
      : undefined;
  const resolvedExplicitProxyUrl = explicitProxyUrl ?? managedProxyUrl;
  // SAFETY: Undici's fetch implements the WHATWG fetch contract that Node's global fetch exposes.
  const undiciSourceFetch = resolveWrappedFetch(undiciFetch as unknown as typeof fetch);
  const sourceFetch =
    !resolvedExplicitProxyUrl && effectiveProxyFetch
      ? resolveWrappedFetch(effectiveProxyFetch)
      : undiciSourceFetch;
  if (effectiveProxyFetch && !explicitProxyUrl) {
    return { fetch: sourceFetch, sourceFetch, close: async () => {} };
  }

  const useEnvProxy = !resolvedExplicitProxyUrl && hasEnvProxy;
  const defaultDispatcherPolicy = resolveTelegramDispatcherPolicy({
    autoSelectFamily: autoSelectDecision,
    dnsResultOrder: dnsDecision.value,
    useEnvProxy,
    forceIpv4: false,
    proxyUrl: resolvedExplicitProxyUrl,
  });
  const defaultDispatcher = createTelegramDispatcher(defaultDispatcherPolicy);
  const shouldBypassEnvProxy = matchesNoProxy(`https://${TELEGRAM_API_HOSTNAME}`);
  const hasExplicitDnsResultOrder =
    (dnsDecision.source === "config" ||
      dnsDecision.source === `env:${TELEGRAM_DNS_RESULT_ORDER_ENV}`) &&
    dnsDecision.value !== "ipv4first";
  const allowStickyFallback =
    !hasExplicitDnsResultOrder &&
    (defaultDispatcher.mode === "direct" ||
      (defaultDispatcher.mode === "env-proxy" && shouldBypassEnvProxy));
  const fallbackDispatcherPolicy = allowStickyFallback
    ? resolveTelegramDispatcherPolicy({
        autoSelectFamily: false,
        dnsResultOrder: "ipv4first",
        useEnvProxy: defaultDispatcher.mode === "env-proxy",
        forceIpv4: true,
        proxyUrl: resolvedExplicitProxyUrl,
      })
    : undefined;
  const ownedDispatchers = new Set<TelegramDispatcher>();
  const createAttempt = (
    policy: PinnedDispatcherPolicy,
    initial?: TelegramDispatcher,
  ): TelegramTransportAttempt => {
    const dispatchers = new Map<boolean, TelegramDispatcher>();
    if (initial) {
      dispatchers.set(false, initial);
      ownedDispatchers.add(initial);
    }
    return {
      exportAttempt: { dispatcherPolicy: policy },
      createDispatcher: (freshConnection = false) => {
        let dispatcher = dispatchers.get(freshConnection);
        if (!dispatcher) {
          dispatcher = createTelegramDispatcher(policy, freshConnection ? 0 : 1).dispatcher;
          dispatchers.set(freshConnection, dispatcher);
          ownedDispatchers.add(dispatcher);
        }
        return dispatcher;
      },
    };
  };
  const transportAttempts = [
    createAttempt(defaultDispatcher.effectivePolicy, defaultDispatcher.dispatcher),
  ];
  if (fallbackDispatcherPolicy) {
    transportAttempts.push({
      ...createAttempt(fallbackDispatcherPolicy),
      logLevel: "debug",
      logMessage: "fetch fallback: enabling sticky IPv4-only dispatcher",
    });
    transportAttempts.push({
      ...createAttempt({
        ...fallbackDispatcherPolicy,
        pinnedHostname: { hostname: TELEGRAM_API_HOSTNAME, addresses: [...TELEGRAM_FALLBACK_IPS] },
      }),
      logLevel: "warn",
      logMessage:
        "fetch fallback: primary connection path failed; trying alternative Telegram API IP",
    });
  }

  let stickyAttemptIndex = 0;
  let stickySuccessCount = 0;
  let primaryProbeDue = false;
  const attemptHealth = transportAttempts.map<TelegramTransportAttemptHealth>(() => ({
    consecutiveFailures: 0,
    cooldownMs: TELEGRAM_TRANSPORT_ATTEMPT_INITIAL_COOLDOWN_MS,
    unhealthyUntilMs: 0,
  }));

  const resetStickyRecoveryProbe = (): void => {
    stickySuccessCount = 0;
    primaryProbeDue = false;
  };

  const getAttemptCooldownError = (attemptIndex: number): Error | null => {
    const health = expectDefined(attemptHealth[attemptIndex], "transport attempt health index");
    if (!isFutureDateTimestampMs(health.unhealthyUntilMs)) {
      return null;
    }
    const remainingMs = Math.max(0, health.unhealthyUntilMs - Date.now());
    return new TelegramRequestNotStartedError(
      `Telegram transport attempts are cooling down; retry after ${remainingMs}ms`,
    );
  };

  const recordAttemptFailure = (attemptIndex: number, err: unknown): void => {
    if (!shouldRetryTelegramTransportFallback(err)) {
      return;
    }
    const health = expectDefined(attemptHealth[attemptIndex], "transport attempt health index");
    health.consecutiveFailures += 1;
    if (health.consecutiveFailures < TELEGRAM_TRANSPORT_ATTEMPT_FAILURE_THRESHOLD) {
      return;
    }
    const cooldownMs = Math.min(
      TELEGRAM_TRANSPORT_ATTEMPT_MAX_COOLDOWN_MS,
      Math.max(TELEGRAM_TRANSPORT_ATTEMPT_INITIAL_COOLDOWN_MS, health.cooldownMs),
    );
    health.consecutiveFailures = 0;
    health.cooldownMs = Math.min(TELEGRAM_TRANSPORT_ATTEMPT_MAX_COOLDOWN_MS, cooldownMs * 2);
    const unhealthyUntilMs = resolveExpiresAtMsFromDurationMs(cooldownMs);
    if (unhealthyUntilMs === undefined) {
      health.unhealthyUntilMs = 0;
      return;
    }
    health.unhealthyUntilMs = unhealthyUntilMs;
    log.warn(
      `telegram transport attempt marked temporarily unhealthy for ${cooldownMs}ms (codes=${formatErrorCodes(err)})`,
    );
  };

  const promoteStickyAttempt = (nextIndex: number, err: unknown, reason?: string): boolean => {
    if (nextIndex <= stickyAttemptIndex || nextIndex >= transportAttempts.length) {
      return false;
    }
    const nextAttempt = expectDefined(
      transportAttempts[nextIndex],
      "validated fallback attempt index",
    );
    if (nextAttempt.logMessage) {
      const reasonText = reason ? `, reason=${reason}` : "";
      const logLine = `${nextAttempt.logMessage} (codes=${formatErrorCodes(err)}${reasonText})`;
      log[nextAttempt.logLevel ?? "warn"](logLine);
    }
    stickyAttemptIndex = nextIndex;
    resetStickyRecoveryProbe();
    return true;
  };

  const recordSuccessfulAttempt = (attemptIndex: number): void => {
    const health = expectDefined(attemptHealth[attemptIndex], "transport attempt health index");
    health.consecutiveFailures = 0;
    health.cooldownMs = TELEGRAM_TRANSPORT_ATTEMPT_INITIAL_COOLDOWN_MS;
    health.unhealthyUntilMs = 0;

    if (stickyAttemptIndex === 0) {
      resetStickyRecoveryProbe();
      return;
    }

    if (attemptIndex < stickyAttemptIndex) {
      stickyAttemptIndex = attemptIndex;
      resetStickyRecoveryProbe();
      return;
    }

    if (attemptIndex !== stickyAttemptIndex) {
      return;
    }

    stickySuccessCount += 1;
    if (stickySuccessCount >= TELEGRAM_STICKY_FALLBACK_PRIMARY_PROBE_SUCCESS_THRESHOLD) {
      stickySuccessCount = 0;
      primaryProbeDue = true;
    }
  };

  let closed = false;
  const resolvedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (closed) {
      throw new TelegramRequestNotStartedError("Telegram transport is closed");
    }
    const method = extractTelegramApiMethod(input);
    const freshConnection = method === "sendmessage" || method === "sendrichmessage";
    // getFile is read-only, so a reset is safe to replay on the next route; sends are not.
    // A reset says little about the route, so that traversal stays in this request and
    // leaves the sticky route alone: a promotion could strand later requests on a dead path.
    const isGetFileReset = (error: unknown) =>
      method === "getfile" && isTelegramDownloadConnectionReset(error);
    let resetFallback = false;
    const shouldRetryRequest = (error: unknown) =>
      !closed &&
      (shouldRetryTelegramTransportFallback(error) || isGetFileReset(error)) &&
      (!freshConnection || isSafeToRetrySendError(error));
    const requestAuthorityAssert = getTelegramRequestAuthority(init);
    const requestFetch = bindTelegramTransportAuthority(sourceFetch, requestAuthorityAssert);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const callerProvidedDispatcher = Boolean(
      // SAFETY: This reads Undici's optional dispatcher extension only to see whether the caller set one.
      (init as RequestInitWithDispatcher | undefined)?.dispatcher,
    );
    const stickyStartIndex = Math.min(stickyAttemptIndex, transportAttempts.length - 1);
    const stickyCooldownError = callerProvidedDispatcher
      ? null
      : getAttemptCooldownError(stickyStartIndex);
    const primaryProbe =
      !callerProvidedDispatcher &&
      stickyStartIndex > 0 &&
      (primaryProbeDue || stickyCooldownError !== null);
    const startIndex = primaryProbe ? 0 : stickyStartIndex;
    if (primaryProbe) {
      primaryProbeDue = false;
    }
    let err: unknown;
    const captureResponse = (response: Response, fallbackAttempt?: number): void => {
      if (!debugProxyCapture) {
        return;
      }
      void debugProxyCapture
        .captureHttpExchangeAsync({
          url: resolveRequestUrl(input),
          method: init?.method ?? "GET",
          // SAFETY: grammY and the Telegram Bot API helpers pass Headers or header records, never pair arrays.
          requestHeaders: init?.headers as Headers | Record<string, string> | undefined,
          requestBody: init?.body ?? null,
          response,
          flowId: randomUUID(),
          meta: {
            subsystem: "telegram-fetch",
            ...(fallbackAttempt === undefined ? {} : { fallbackAttempt }),
          },
        })
        .catch(() => {});
    };

    let ambiguousAttemptError: unknown;
    const recordAmbiguousError = (error: unknown) => {
      if (
        ambiguousAttemptError === undefined &&
        !isSafeToRetrySendError(error) &&
        !findTelegramRequestAuthorityError(error)
      ) {
        ambiguousAttemptError = error;
        markTelegramRequestAmbiguousAttempt();
      }
    };
    const resolveTerminalError = (error: unknown) =>
      ambiguousAttemptError !== undefined &&
      (isSafeToRetrySendError(error) || findTelegramRequestAuthorityError(error) !== undefined)
        ? ambiguousAttemptError
        : error;

    if (callerProvidedDispatcher) {
      try {
        const response = await requestFetch(input, init);
        signal?.throwIfAborted();
        captureResponse(response);
        return response;
      } catch (caught) {
        signal?.throwIfAborted();
        recordAmbiguousError(caught);
        if (!shouldRetryRequest(caught)) {
          throw resolveTerminalError(caught);
        }
        try {
          assertTelegramRequestAuthority(requestAuthorityAssert);
        } catch (authorityError) {
          throw resolveTerminalError(authorityError);
        }
        let response: Response;
        try {
          response = await requestFetch(input, init ?? {});
        } catch (retryCaught) {
          throw resolveTerminalError(retryCaught);
        }
        signal?.throwIfAborted();
        return response;
      }
    }

    for (
      let attemptIndex = startIndex;
      attemptIndex < transportAttempts.length;
      attemptIndex += 1
    ) {
      const attempt = expectDefined(
        transportAttempts[attemptIndex],
        "transport attempt loop index",
      );
      if (attemptIndex > startIndex) {
        try {
          assertTelegramRequestAuthority(requestAuthorityAssert);
        } catch (authorityError) {
          throw resolveTerminalError(authorityError);
        }
        if (!resetFallback) {
          promoteStickyAttempt(attemptIndex, err);
        }
      }
      const cooldownError = getAttemptCooldownError(attemptIndex);
      if (cooldownError) {
        err = cooldownError;
        continue;
      }
      let requestStarted = false;
      let resetBeforeRequestStart = false;
      try {
        const dispatcher = attempt.createDispatcher(freshConnection);
        const requestDispatcher =
          freshConnection && attempt.exportAttempt.dispatcherPolicy?.mode === "direct"
            ? dispatcher.compose(
                (dispatch) => (dispatchOptions, handler) =>
                  dispatch(dispatchOptions, {
                    ...handler,
                    onRequestStart(controller, context) {
                      requestStarted = true;
                      handler.onRequestStart?.call(this, controller, context);
                    },
                    onResponseError(controller, error) {
                      resetBeforeRequestStart =
                        !requestStarted && collectErrorCodes(error).has("ECONNRESET");
                      handler.onResponseError?.call(this, controller, error);
                    },
                  }),
              )
            : dispatcher;
        const response = await requestFetch(input, init, requestDispatcher);
        signal?.throwIfAborted();
        captureResponse(response, attemptIndex === startIndex ? undefined : attemptIndex);
        recordSuccessfulAttempt(attemptIndex);
        return response;
      } catch (caught) {
        signal?.throwIfAborted();
        if (findTelegramRequestAuthorityError(caught)) {
          throw resolveTerminalError(caught);
        }
        if (resetBeforeRequestStart && !requestStarted) {
          throw resolveTerminalError(
            new TelegramRequestNotStartedError("Telegram connection reset before request start", {
              cause: caught,
            }),
          );
        }
        const tunnelFailure = describeProxyTunnelFailure(
          attempt.exportAttempt.dispatcherPolicy?.mode,
          caught,
        );
        if (tunnelFailure) {
          throw resolveTerminalError(
            new TelegramRequestNotStartedError(
              `Telegram proxy tunnel did not open: ${tunnelFailure}`,
              { cause: caught },
            ),
          );
        }
        err = caught;
        recordAmbiguousError(caught);
        recordAttemptFailure(attemptIndex, err);
        if (!shouldRetryRequest(err)) {
          throw resolveTerminalError(err);
        }
        resetFallback ||= isGetFileReset(err);
      }
    }

    throw resolveTerminalError(err);
  }) as typeof fetch; // SAFETY: The wrapper keeps fetch's (input, init) call and returns the transport Response.

  return {
    fetch: resolvedFetch,
    sourceFetch,
    dispatcherAttempts: transportAttempts.map((attempt) => attempt.exportAttempt),
    forceFallback: (reason: string, err?: unknown) =>
      promoteStickyAttempt(stickyAttemptIndex + 1, err ?? new Error("forced fallback"), reason),
    close: async () => {
      closed = true;
      const toDestroy = [...ownedDispatchers];
      ownedDispatchers.clear();
      await Promise.allSettled(toDestroy.map(async (dispatcher) => dispatcher.destroy()));
    },
  };
}
