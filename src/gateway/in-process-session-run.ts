import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionEntry } from "../config/sessions/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** Committed creation facts, not authority or a reusable empty-transcript snapshot. */
export type FreshChildSession = Readonly<{
  agentId: string;
  storePath: string;
  entry: SessionEntry;
}>;

/** A host-bound prerequisite for a room turn. JSON callers cannot manufacture it. */
export type RoomPostBeforeInput = (admission: {
  agentId: string;
  sessionKey?: string;
  sessionId: string;
  channel?: string;
  accountId?: string;
  to?: string;
  threadId?: string | number;
  deliver: boolean;
  assertCurrent: () => void;
}) => Promise<void>;

/** The lifecycle owner supplies its captured target, never a later reread of a session key. */
export type PreparedSessionRun = Readonly<{
  sessionKey: string;
  sessionId: string;
  lifecycleRevision: string | null;
  runId: string;
  freshChild?: FreshChildSession;
  postBeforeInput?: RoomPostBeforeInput;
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

export function getRoomPostBeforeInput(request: object): RoomPostBeforeInput | undefined {
  return getInProcessSessionRun("agent", request)?.postBeforeInput;
}

/** Wire fields cannot grant this alternative; live source and own-session checks still apply. */
export function isInProcessSessionRun(method: string, params: unknown): boolean {
  return getInProcessSessionRun(method, params) !== undefined;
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
