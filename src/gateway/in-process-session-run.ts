import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** Committed creation facts, not authority or a reusable empty-transcript snapshot. */
export type FreshChildSession = Readonly<{
  agentId: string;
  storePath: string;
  entry: SessionEntry;
}>;

/** The lifecycle owner supplies its captured target, never a later reread of a session key. */
export type PreparedSessionRun = Readonly<{
  sessionKey: string;
  sessionId: string;
  lifecycleRevision: string | null;
  runId: string;
  freshChild?: FreshChildSession;
  /** The host owns either an exact child dispatch or delivery back to its retained requester. */
  continuation?: Readonly<{
    kind: "child" | "requester";
    sessionKey: string;
    authority: AdmittedRunOperatorAuthority;
  }>;
}>;

// Source tools and the published Gateway must recognize the same host-owned request.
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

/** Only the first host-bound admission consumes creation facts; wire copies cannot. */
export function takeInProcessFreshChildSession(params: object): FreshChildSession | undefined {
  const launch = getInProcessSessionRun("agent", params);
  if (!launch) {
    return undefined;
  }
  const { freshChild, ...identity } = launch;
  runs.set(params, identity);
  return freshChild;
}

/** Wire fields cannot grant this alternative; live source and own-session checks still apply. */
export function isInProcessSessionRun(method: string, params: unknown): boolean {
  return getInProcessSessionRun(method, params) !== undefined;
}

/** A host-owned continuation carries only the authenticated parent's exact run route. */
export function isInProcessDelegatedSessionRun(
  method: string,
  params: unknown,
  authority: AdmittedRunOperatorAuthority | undefined,
  target: { canonicalKey: string; entry: SessionEntry },
): boolean {
  const run = getInProcessSessionRun(method, params);
  const continuation = run?.continuation;
  const { entry } = target;
  return Boolean(
    run &&
    continuation &&
    authority?.source &&
    authority.source === continuation.authority.source &&
    authority.profileId === continuation.authority.profileId &&
    !authority.signal?.aborted &&
    !continuation.authority.signal?.aborted &&
    target.canonicalKey === run.sessionKey &&
    entry.sessionId === run.sessionId &&
    (entry.lifecycleRevision ?? null) === run.lifecycleRevision &&
    (continuation.kind === "requester"
      ? continuation.sessionKey === target.canonicalKey
      : entry.spawnedBy === continuation.sessionKey &&
        (entry.parentSessionKey ?? entry.spawnedBy) === continuation.sessionKey) &&
    entry.archivedAt === undefined &&
    (!("access" in entry) || entry.access === undefined) &&
    (entry.visibility ?? "shared") === "shared" &&
    entry.incognito !== true,
  );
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
