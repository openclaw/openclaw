import { AsyncLocalStorage } from "node:async_hooks";
import { withGuardedFetchRequestAuthority } from "../infra/net/fetch-request-authority.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const REQUEST_SIGNAL_KEY = Symbol.for("openclaw.sessionMcpRequestSignal");
const requestSignals = resolveGlobalSingleton<AsyncLocalStorage<AbortSignal>>(
  REQUEST_SIGNAL_KEY,
  () => new AsyncLocalStorage(),
);

export function getSessionMcpRequestSignal(): AbortSignal | undefined {
  const caller = requestSignals.getStore();
  const owner = getAsyncWorkSignal();
  return caller && owner ? AbortSignal.any([caller, owner]) : (caller ?? owner);
}

export function runWithSessionMcpRequestSignal<T>(
  signal: AbortSignal | undefined,
  run: () => T,
): T {
  return signal ? requestSignals.run(signal, run) : run();
}

const CALL_AUTHORITY_KEY = Symbol.for("openclaw.sessionMcpToolCallAuthority");
type CallAuthority = (() => void) | { delegated: () => void };
const callAuthorities = resolveGlobalSingleton<AsyncLocalStorage<CallAuthority>>(
  CALL_AUTHORITY_KEY,
  () => new AsyncLocalStorage(),
);

export function getSessionMcpToolCallAuthority(): (() => void) | undefined {
  const current = callAuthorities.getStore();
  return typeof current === "function" ? current : current?.delegated;
}

export function runWithSessionMcpToolCallAuthority<T>(
  assertCurrent: (() => void) | undefined,
  run: () => T,
): T {
  if (!assertCurrent) {
    return run();
  }
  return typeof callAuthorities.getStore() === "object"
    ? runWithDelegatedMcpToolCallAuthority(assertCurrent, run)
    : callAuthorities.run(assertCurrent, run);
}

export function runWithDelegatedMcpToolCallAuthority<T>(
  assertCurrent: () => void,
  run: () => T,
): T {
  const outer = getSessionMcpToolCallAuthority();
  const delegated =
    !outer || outer === assertCurrent
      ? assertCurrent
      : () => {
          outer();
          assertCurrent();
        };
  return callAuthorities.run({ delegated }, run);
}

export function runOutsideSessionMcpToolCallAuthority<T>(run: () => T): T {
  return callAuthorities.exit(run);
}

const READ_ONLY_PROBE_KEY = Symbol.for("openclaw.sessionMcpReadOnlyProbe");
const readOnlyProbes = resolveGlobalSingleton<AsyncLocalStorage<boolean>>(
  READ_ONLY_PROBE_KEY,
  () => new AsyncLocalStorage(),
);

export function isSessionMcpReadOnlyProbeContext(): boolean {
  return readOnlyProbes.getStore() === true;
}

export function runInSessionMcpReadOnlyProbeContext<T>(run: () => T): T {
  return readOnlyProbes.run(true, run);
}

export class SessionMcpReadOnlyProbeUnavailableError extends Error {
  constructor() {
    super("Session MCP read-only probe credentials are unavailable");
    this.name = "SessionMcpReadOnlyProbeUnavailableError";
  }
}

export function isSessionMcpReadOnlyProbeUnavailableError(error: unknown): boolean {
  return (
    error instanceof SessionMcpReadOnlyProbeUnavailableError ||
    (error instanceof Error && error.cause instanceof SessionMcpReadOnlyProbeUnavailableError)
  );
}

export function withSessionMcpCallerAuthority<A extends unknown[], T>(
  request: (...args: A) => Promise<T>,
): (...args: A) => Promise<T> {
  const callerAuthority = getSessionMcpToolCallAuthority();
  return callerAuthority
    ? (...args) => {
        callerAuthority();
        return withGuardedFetchRequestAuthority(callerAuthority, () => request(...args));
      }
    : request;
}
