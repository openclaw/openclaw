import {
  resolveTimestamp,
  resolveSessionLifecycleTimestampsWithHeader,
} from "./lifecycle-timestamps.js";
import type { SessionLifecycleTimestamps } from "./lifecycle.types.js";
import { canonicalizeMainSessionAlias } from "./main-session.js";
import { loadTranscriptHeaderSync } from "./session-accessor.js";
import { SESSION_LIFECYCLE_CHANGED_ERROR_REASON } from "./session-work-start.js";
import { isTerminalSessionStatus, type SessionEntry, type SessionScope } from "./types.js";
export {
  createSessionWorkStartChangedError,
  isSessionWorkStartInvalidatedError,
  SessionWorkStartChangedError,
  SessionWorkStartInvalidatedError,
} from "./work-start-error.js";

export {
  resolveSessionWorkStartError,
  SESSION_LIFECYCLE_CHANGED_ERROR_REASON,
} from "./session-work-start.js";

export function isSessionLifecycleChangedGatewayError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== "GatewayClientRequestError") {
    return false;
  }
  const details: unknown = Reflect.get(error, "details");
  return (
    Reflect.get(error, "gatewayCode") === "INVALID_REQUEST" &&
    typeof details === "object" &&
    details !== null &&
    Reflect.get(details, "reason") === SESSION_LIFECYCLE_CHANGED_ERROR_REASON
  );
}

type TerminalMainSessionTranscriptRegistryParams = {
  entry: SessionEntry | undefined;
  sessionScope?: SessionScope;
  sessionKey?: string;
  agentId: string;
  mainKey?: string;
  storePath?: string;
};

type TerminalMainSessionTranscriptRegistryCheck = {
  sessionId: string;
  registryTimestampMs: number;
};

function resolvePositiveTimestamp(value: number | undefined): number | undefined {
  const timestampMs = resolveTimestamp(value);
  return timestampMs !== undefined && timestampMs > 0 ? timestampMs : undefined;
}

export function resolveSessionLifecycleTimestamps(params: {
  entry: Parameters<typeof resolveSessionLifecycleTimestampsWithHeader>[0]["entry"];
  agentId?: string;
  sessionKey?: string;
  storePath?: string;
  readHeader?: (sessionId: string) => unknown;
}): SessionLifecycleTimestamps {
  return resolveSessionLifecycleTimestampsWithHeader({
    ...params,
    readHeader: (scope) =>
      params.readHeader ? params.readHeader(scope.sessionId) : loadTranscriptHeaderSync(scope),
  });
}

export function resolveTerminalMainSessionTranscriptRegistryCheck(
  params: TerminalMainSessionTranscriptRegistryParams,
): TerminalMainSessionTranscriptRegistryCheck | undefined {
  if (!params.entry || !params.sessionKey) {
    return undefined;
  }
  const configuredMainSessionKey = canonicalizeMainSessionAlias({
    cfg: { session: { scope: params.sessionScope, mainKey: params.mainKey } },
    agentId: params.agentId,
    sessionKey: params.mainKey ?? "main",
  });
  const candidateSessionKey = canonicalizeMainSessionAlias({
    cfg: { session: { scope: params.sessionScope, mainKey: params.mainKey } },
    agentId: params.agentId,
    sessionKey: params.sessionKey,
  });
  if (candidateSessionKey !== configuredMainSessionKey) {
    return undefined;
  }
  if (!isTerminalSessionStatus(params.entry.status)) {
    return undefined;
  }
  if (params.entry.status === "done") {
    return undefined;
  }
  if (
    params.entry.status === "failed" ||
    (params.entry.status === "killed" && params.entry.abortedLastRun === true)
  ) {
    return undefined;
  }
  const registryTimestampMs = resolvePositiveTimestamp(params.entry.updatedAt);
  if (registryTimestampMs === undefined) {
    return undefined;
  }
  const sessionId = params.entry.sessionId.trim();
  if (!sessionId) {
    return undefined;
  }
  return { sessionId, registryTimestampMs };
}

export type SessionConversation = Pick<SessionEntry, "lifecycleRevision">;

/** False once a chat was reset. Compaction can replace the transcript of the same conversation. */
export function isSameSessionConversation(a: SessionConversation, b: SessionConversation): boolean {
  return a.lifecycleRevision === b.lifecycleRevision;
}
