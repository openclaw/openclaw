import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionEntry, SubagentLaunchOrigin } from "../config/sessions/types.js";
import type { RpcSourceIdentity } from "../sessions/session-controller.rpc-sources.js";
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
  runId: string;
  freshChild?: FreshChildSession;
  launchRestriction?: { agentId: string; storePath: string; origin: SubagentLaunchOrigin };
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

export function readInProcessLaunchRestriction(
  request: object,
  runId: string,
  target: RpcSourceIdentity,
) {
  const launch = getInProcessSessionRun("agent", request);
  const restriction = launch?.launchRestriction;
  return restriction &&
    launch.runId === runId &&
    launch.sessionKey === target.sessionKey &&
    launch.sessionId === target.sessionId &&
    restriction.agentId === target.agentId &&
    restriction.storePath === target.storePath
    ? restriction.origin
    : undefined;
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
