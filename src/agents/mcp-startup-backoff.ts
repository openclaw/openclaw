import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  collectErrorGraphCandidates,
  readErrorCauses,
} from "@openclaw/normalization-core/error-coercion";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { runInDetachedGuardedFetchContext } from "../infra/net/fetch-request-authority.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  monotonicDeadlineAfter,
  monotonicNow,
  remainingMonotonicMs,
} from "../shared/monotonic-time.js";
import type { SessionMcpRequesterScope } from "./agent-bundle-mcp-types.js";
import { McpOAuthDiagnosticError } from "./mcp-oauth-identity.js";
import { McpOAuthScopeLimitError } from "./mcp-oauth-scope-limit.js";

type LaunchHint = (error: unknown, diagnostic: string) => string | undefined;
type RateLimitKeys = { catalog: string; initialize: string };
type AuthorizationFailure = "required" | "scopeRefused";

type StartupState = {
  owner: AbortSignal;
  delayMs: number;
  retryAfterMs: number;
  message: string;
  promptMessage?: string;
  scopeLimitError?: McpOAuthScopeLimitError;
  launchHint?: string;
  pending?: Promise<void>;
  authorization?: AuthorizationObservation & { error: Error; kind: AuthorizationFailure };
};

type AuthorizationObservation = { isCurrent: () => boolean; dispose: () => void };
type StartupCapture = {
  authorization: (
    error: Error,
    kind: AuthorizationFailure,
    observe: () => AuthorizationObservation,
  ) => void;
  initializeRetry: (deadline: number) => void;
};
const startupCapture = resolveGlobalSingleton(
  Symbol.for("openclaw.mcpStartupCapture"),
  () => new AsyncLocalStorage<StartupCapture>(),
);

/**
 * Runs session-owned MCP connection work outside the requesting run's async context, keeping the
 * guarded-fetch authority and the startup capture so handshake requests stay guarded and startup
 * failures still record backoff.
 */
export function runInDetachedMcpStartupContext<T>(run: () => T): T {
  const capture = startupCapture.getStore();
  return runInDetachedGuardedFetchContext(() =>
    capture ? startupCapture.run(capture, run) : run(),
  );
}

export function recordMcpInitializeRetryDeadline(deadline: number): void {
  startupCapture.getStore()?.initializeRetry(deadline);
}

export function recordMcpStartupAuthorization(
  error: Error,
  kind: AuthorizationFailure,
  observe: () => AuthorizationObservation,
): void {
  startupCapture.getStore()?.authorization(error, kind, observe);
}

const startups = resolveGlobalSingleton(
  Symbol.for("openclaw.mcpStartupBackoff"),
  () => new Map<string, StartupState>(),
);

let errorModule: Promise<typeof import("./mcp-error.js")> | undefined;

export class McpStartupBackoffError extends Error {
  readonly retryAfterMs: number;
  readonly authorizationRequired: boolean;
  readonly promptMessage?: string;
  readonly scopeLimitError?: McpOAuthScopeLimitError;
  readonly scopeRefusalIsCurrent?: () => boolean;
  readonly launchHint?: string;

  constructor(
    state: StartupState,
    readonly reportFailure: boolean,
    signal: AbortSignal,
    recoveryRetryMs: number,
  ) {
    const authorizationRequired = state.authorization?.kind === "required";
    const retryAfterMs = authorizationRequired
      ? Infinity
      : state.owner === signal && state.delayMs === 30_000
        ? state.retryAfterMs - state.delayMs + recoveryRetryMs
        : state.retryAfterMs;
    const retryAt = new Date(Date.now() + remainingMonotonicMs(retryAfterMs));
    const retryHint = Number.isNaN(retryAt.getTime())
      ? "the server's requested delay"
      : retryAt.toISOString();
    super(
      authorizationRequired
        ? state.message
        : `${state.message}; server unavailable; retry after ${retryHint}. Check server reachability or reload MCP after fixing it.`,
    );
    this.retryAfterMs = retryAfterMs;
    this.authorizationRequired = authorizationRequired;
    this.launchHint = state.launchHint;
    this.promptMessage =
      state.promptMessage ??
      (state.launchHint
        ? `You can retry after ${retryHint} or reload MCP after repairs. ${state.launchHint}`
        : undefined);
    this.scopeLimitError = state.scopeLimitError;
    this.scopeRefusalIsCurrent =
      state.authorization?.kind === "scopeRefused" ? state.authorization.isCurrent : undefined;
  }
}

export function resetMcpStartupBackoff(key?: string): void {
  if (key === undefined) {
    for (const state of startups.values()) {
      state.authorization?.dispose();
    }
    startups.clear();
  } else {
    startups.get(key)?.authorization?.dispose();
    startups.delete(key);
  }
}

function getMcpStartupBackoff(
  key: string,
  signal: AbortSignal,
  recoveryRetryMs: number,
  authorizationKey: string,
  rateLimitKeys: RateLimitKeys,
): McpStartupBackoffError | undefined {
  const stateKey = startups.has(authorizationKey) ? authorizationKey : key;
  let state = startups.get(stateKey);
  if (state?.authorization && !state.authorization.isCurrent()) {
    resetMcpStartupBackoff(stateKey);
    state = startups.get(key);
  }
  let backoff = state?.message
    ? new McpStartupBackoffError(state, false, signal, recoveryRetryMs)
    : undefined;
  for (const limitKey of [rateLimitKeys.catalog, rateLimitKeys.initialize]) {
    const limited = startups.get(limitKey);
    if (
      limited &&
      monotonicNow() < limited.retryAfterMs &&
      (!backoff || limited.retryAfterMs > backoff.retryAfterMs)
    ) {
      backoff = new McpStartupBackoffError(limited, false, signal, recoveryRetryMs);
    }
  }
  return backoff;
}

async function connectWithMcpStartupBackoff(
  key: string,
  signal: AbortSignal,
  connect: () => Promise<void>,
  recoveryRetryMs: number,
  authorizationKey: string,
  rateLimitKeys: RateLimitKeys,
  launchHint?: LaunchHint,
): Promise<void> {
  const { redactMcpDiagnosticError } = await (errorModule ??= import("./mcp-error.js"));
  while (startups.get(key)?.pending) {
    await racePromiseWithAbortSignal(
      startups.get(key)!.pending!.catch(() => undefined),
      signal,
    );
  }
  signal.throwIfAborted();
  const backoff = getMcpStartupBackoff(
    key,
    signal,
    recoveryRetryMs,
    authorizationKey,
    rateLimitKeys,
  );
  if (backoff && monotonicNow() < backoff.retryAfterMs) {
    throw backoff;
  }
  const state: StartupState = startups.get(key) ?? {
    owner: signal,
    delayMs: 15_000,
    retryAfterMs: 0,
    message: "",
  };
  startups.set(key, state);
  let stateKey = key;
  let capturing = true;
  try {
    state.pending = startupCapture.run(
      {
        authorization(error, kind, observe) {
          if (capturing && startups.get(key) === state) {
            state.authorization?.dispose();
            state.authorization = { error, kind, ...observe() };
          }
        },
        initializeRetry(deadline) {
          if (
            !capturing ||
            signal.aborted ||
            startups.get(key) !== state ||
            !Number.isFinite(deadline) ||
            deadline <= monotonicNow()
          ) {
            return;
          }
          const prior = startups.get(rateLimitKeys.initialize);
          if (!prior || deadline > prior.retryAfterMs) {
            startups.set(rateLimitKeys.initialize, {
              owner: signal,
              delayMs: 0,
              retryAfterMs: deadline,
              message: "MCP initialization rate limited (HTTP 429)",
            });
          }
        },
      },
      connect,
    );
    await state.pending;
    if (startups.get(key) === state) {
      resetMcpStartupBackoff(key);
    }
  } catch (error) {
    if (
      signal.aborted ||
      (state.authorization &&
        !collectErrorGraphCandidates(error, readErrorCauses).includes(state.authorization.error))
    ) {
      state.authorization?.dispose();
      state.authorization = undefined;
    }
    if (signal.aborted) {
      if (!state.message && startups.get(key) === state) {
        startups.delete(key);
      }
      throw error;
    }
    state.delayMs = Math.min(state.delayMs * 2, 600_000);
    state.retryAfterMs = monotonicDeadlineAfter(state.delayMs);
    state.message = redactMcpDiagnosticError(error);
    const causes = collectErrorGraphCandidates(error, readErrorCauses);
    const oauthError = causes.find((candidate) => candidate instanceof McpOAuthDiagnosticError);
    const hint =
      launchHint &&
      !state.authorization &&
      !oauthError &&
      !causes.some((candidate) => candidate instanceof McpOAuthScopeLimitError)
        ? launchHint(error, state.message)
        : undefined;
    state.launchHint = hint ? redactMcpDiagnosticError(hint) : undefined;
    if (state.launchHint) {
      state.message = `${state.message}. ${state.launchHint}`;
    }
    state.promptMessage =
      oauthError instanceof McpOAuthDiagnosticError ? oauthError.promptMessage : undefined;
    state.scopeLimitError = causes.find(
      (candidate): candidate is McpOAuthScopeLimitError =>
        candidate instanceof McpOAuthScopeLimitError,
    );
    const authorizationRequired = state.authorization?.kind === "required";
    const reportFailure =
      !authorizationRequired ||
      !startups.has(authorizationKey) ||
      startups.get(authorizationKey) === state;
    if (authorizationRequired && startups.get(key) === state && authorizationKey !== key) {
      resetMcpStartupBackoff(authorizationKey);
      startups.delete(key);
      stateKey = authorizationKey;
      startups.set(stateKey, state);
    }
    const failure = new McpStartupBackoffError(state, reportFailure, signal, recoveryRetryMs);
    const limit = startups.get(rateLimitKeys.initialize);
    if (limit && limit.retryAfterMs > failure.retryAfterMs) {
      throw new McpStartupBackoffError(limit, reportFailure, signal, recoveryRetryMs);
    }
    throw failure;
  } finally {
    capturing = false;
    state.pending = undefined;
    if (startups.get(stateKey) !== state) {
      state.authorization?.dispose();
    }
    trimMcpStartupBackoff();
  }
}

function trimMcpStartupBackoff(): void {
  if (startups.size <= 1_024) {
    return;
  }
  // Expired server deadlines have no retry history. Reclaim them before
  // evicting an older, still-active backoff.
  const now = monotonicNow();
  for (const [key, state] of startups) {
    if (
      !state.pending &&
      !state.authorization &&
      state.delayMs === 0 &&
      state.retryAfterMs <= now
    ) {
      resetMcpStartupBackoff(key);
    }
  }
  for (const [oldKey, oldState] of startups) {
    if (startups.size <= 1_024) {
      break;
    }
    if (!oldState.pending) {
      resetMcpStartupBackoff(oldKey);
    }
  }
}

export function createMcpStartupBackoff(params: {
  identity: readonly [
    workspaceDir: string,
    agentDir: string | undefined,
    requester: SessionMcpRequesterScope | undefined,
    serverName: string,
    configFingerprint: string,
  ];
  signal: AbortSignal;
  recoveryRetryMs: number;
  runScoped: boolean;
}) {
  const key = JSON.stringify([...params.identity, ...(params.runScoped ? [randomUUID()] : [])]);
  const authorizationKey = JSON.stringify([...params.identity.slice(2), "oauth-authorization"]);
  const rateLimitKeys = {
    catalog: JSON.stringify([...params.identity, "catalog-rate-limit"]),
    initialize: JSON.stringify([...params.identity, "initialize-rate-limit"]),
  };
  let catalogCapture: { refusal?: AuthorizationObservation & { error: Error } } | undefined;
  const clearCatalogCapture = () => {
    const refusal = catalogCapture?.refusal;
    catalogCapture = undefined;
    refusal?.dispose();
    return refusal !== undefined;
  };
  return {
    async observeCatalog<T>(request: () => Promise<T>): Promise<T> {
      clearCatalogCapture();
      const capture: NonNullable<typeof catalogCapture> = {};
      catalogCapture = capture;
      let capturing = true;
      let retainRefusal = false;
      try {
        return await startupCapture.run(
          {
            authorization(error, kind, observe) {
              if (kind === "scopeRefused" && capturing && catalogCapture === capture) {
                capture.refusal?.dispose();
                capture.refusal = { error, ...observe() };
              }
            },
            initializeRetry() {},
          },
          request,
        );
      } catch (error) {
        retainRefusal =
          !params.signal.aborted &&
          capture.refusal !== undefined &&
          collectErrorGraphCandidates(error, readErrorCauses).includes(capture.refusal.error);
        throw error;
      } finally {
        capturing = false;
        if (!retainRefusal && catalogCapture === capture) {
          clearCatalogCapture();
        }
      }
    },
    clearReplacedCatalogRefusal() {
      return catalogCapture?.refusal?.isCurrent() === false && clearCatalogCapture();
    },
    getCatalogBackoff: () => {
      const state = startups.get(rateLimitKeys.catalog);
      return state && monotonicNow() < state.retryAfterMs
        ? new McpStartupBackoffError(state, false, params.signal, params.recoveryRetryMs)
        : undefined;
    },
    get: () =>
      getMcpStartupBackoff(
        key,
        params.signal,
        params.recoveryRetryMs,
        authorizationKey,
        rateLimitKeys,
      ),
    connect: (connect: () => Promise<void>, launchHint?: LaunchHint) =>
      connectWithMcpStartupBackoff(
        key,
        params.signal,
        connect,
        params.recoveryRetryMs,
        authorizationKey,
        rateLimitKeys,
        launchHint,
      ),
    async recordCatalogFailure(error: unknown): Promise<McpStartupBackoffError | undefined> {
      const { SdkHttpError } = await import("@modelcontextprotocol/client");
      if (
        !(error instanceof SdkHttpError) ||
        error.status !== 429 ||
        error.data.mcpMethod !== "tools/list"
      ) {
        return undefined;
      }
      params.signal.throwIfAborted();
      const requested = error.data.retryAfterMs;
      const state: StartupState = {
        owner: params.signal,
        delayMs: 0,
        retryAfterMs: Math.max(
          monotonicDeadlineAfter(params.recoveryRetryMs),
          typeof requested === "number" && Number.isFinite(requested) ? requested : 0,
          startups.get(rateLimitKeys.catalog)?.retryAfterMs ?? 0,
        ),
        message: "MCP tool listing rate limited (HTTP 429)",
      };
      startups.set(rateLimitKeys.catalog, state);
      trimMcpStartupBackoff();
      return new McpStartupBackoffError(state, true, params.signal, params.recoveryRetryMs);
    },
    reset() {
      resetMcpStartupBackoff(key);
      resetMcpStartupBackoff(authorizationKey);
      resetMcpStartupBackoff(rateLimitKeys.catalog);
      resetMcpStartupBackoff(rateLimitKeys.initialize);
      return clearCatalogCapture();
    },
    dispose() {
      clearCatalogCapture();
      if (params.runScoped) {
        resetMcpStartupBackoff(key);
      }
    },
  };
}
