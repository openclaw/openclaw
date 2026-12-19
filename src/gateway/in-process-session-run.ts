import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type FreshChildSession = Readonly<{
  agentId: string;
  storePath: string;
  entry: SessionEntry;
}>;

export type PreparedSessionRun = Readonly<{
  sessionKey: string;
  sessionId: string;
  lifecycleRevision: string | null;
  continuationChainId?: string;
  runId: string;
  freshChild?: FreshChildSession;
}>;

const runs = resolveGlobalSingleton<WeakMap<object, PreparedSessionRun>>(
  Symbol.for("openclaw.inProcessSessionRuns"),
  () => new WeakMap(),
);

export function bindInProcessSessionRun<T extends Record<string, unknown>>(
  request: T,
  launch: PreparedSessionRun,
) {
  if (request.sessionKey !== launch.sessionKey || request.idempotencyKey !== launch.runId) {
    throw new Error("Session run does not match its prepared target");
  }
  const bound = {
    ...request,
    expectedExistingSessionId: launch.sessionId,
    expectedExistingSessionLifecycleRevision: launch.lifecycleRevision,
  };
  runs.set(bound, {
    ...launch,
  });
  return bound;
}

export function takeInProcessFreshChildSession(params: object): FreshChildSession | undefined {
  const launch = getInProcessSessionRun("agent", params);
  if (!launch) {
    return undefined;
  }
  const { freshChild, ...identity } = launch;
  runs.set(params, identity);
  return freshChild;
}

export function isInProcessSessionRun(method: string, params: unknown): boolean {
  return getInProcessSessionRun(method, params) !== undefined;
}

export function readInProcessSessionRunContinuationChainId(params: object): string | undefined {
  return getInProcessSessionRun("agent", params)?.continuationChainId;
}

function getInProcessSessionRun(method: string, params: unknown): PreparedSessionRun | undefined {
  const request = asOptionalRecord(params);
  const launch = method === "agent" && request ? runs.get(request) : undefined;
  return launch &&
    request?.sessionKey === launch.sessionKey &&
    request.idempotencyKey === launch.runId &&
    request.expectedExistingSessionId === launch.sessionId &&
    request.expectedExistingSessionLifecycleRevision === launch.lifecycleRevision
    ? launch
    : undefined;
}
