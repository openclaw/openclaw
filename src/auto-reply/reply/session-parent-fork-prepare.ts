import type { InternalSessionEntry, SessionEntry } from "../../config/sessions.js";
import { findSessionTranscriptHeader } from "../../config/sessions/session-entry-codec.js";
import { buildSessionForkSource } from "../../config/sessions/session-entry-lineage.js";
import { readSessionTranscriptAnchorsAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { forkSessionFromParent, resolveParentForkDecision } from "./session-fork.js";

export async function prepareReplySessionParentFork(params: {
  agentId: string;
  alreadyForked: boolean;
  parentSessionKey?: string;
  readEntry: (sessionKey: string) => SessionEntry | undefined;
  sessionEntry: SessionEntry;
  sessionKey: string;
  storePath: string;
  warn: (message: string) => void;
}): Promise<SessionEntry> {
  if (
    !params.parentSessionKey ||
    params.parentSessionKey === params.sessionKey ||
    params.alreadyForked
  ) {
    return params.sessionEntry;
  }
  const parentEntry = params.readEntry(params.parentSessionKey);
  if (!parentEntry?.sessionId) {
    return params.sessionEntry;
  }
  const own = await readSessionTranscriptAnchorsAsync(
    {
      agentId: params.agentId,
      storePath: params.storePath,
      sessionKey: params.sessionKey,
      sessionId: params.sessionEntry.sessionId,
    },
    { entryIds: [], includeHeader: true },
  );
  const header = findSessionTranscriptHeader([own.header]);
  if (header && header.parentSession === undefined) {
    return params.sessionEntry;
  }
  const forkParams = {
    parentSessionKey: params.parentSessionKey,
    parentEntry,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    targetSessionId: params.sessionEntry.sessionId,
    storePath: params.storePath,
  };
  const decision = await resolveParentForkDecision(forkParams);
  if (decision.status === "skip") {
    // The parent branch is too large to inherit usefully. Start fresh and
    // mark as handled so the thread does not retry this decision every turn.
    params.warn(
      `skipping parent fork (parent too large): parentKey=${params.parentSessionKey} → sessionKey=${params.sessionKey} ` +
        `parentTokens=${decision.parentTokens} maxTokens=${decision.maxTokens}`,
    );
    return { ...params.sessionEntry, forkedFromParent: true };
  }
  const fork = await forkSessionFromParent(forkParams);
  if (!fork) {
    throw new Error("Could not copy the parent conversation. Please try again.");
  }
  params.warn(
    `forking from parent session: parentKey=${params.parentSessionKey} → sessionKey=${params.sessionKey} ` +
      `parentTokens=${decision.parentTokens ?? "unknown"}`,
  );
  const forkedEntry: InternalSessionEntry = {
    ...params.sessionEntry,
    resumeAfterRestart: undefined,
    abortedLastRun: false,
    sessionId: fork.sessionId,
    nativeRuntimeConsent: undefined,
    lifecycleRunId: undefined,
    lastRunId: undefined,
    forkSource: buildSessionForkSource({ sessionKey: params.parentSessionKey, entry: parentEntry }),
    forkedFromParent: true,
    totalTokens: undefined,
    totalTokensFresh: false,
    totalTokensVersion: undefined,
  };
  return forkedEntry;
}
