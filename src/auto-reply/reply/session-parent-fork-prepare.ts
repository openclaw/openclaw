import type { InternalSessionEntry, SessionEntry } from "../../config/sessions.js";
import {
  assertCurrentSessionTranscriptHeader,
  findSessionTranscriptHeader,
} from "../../config/sessions/session-entry-codec.js";
import { buildSessionForkSource } from "../../config/sessions/session-entry-lineage.js";
import { readSessionTranscriptAnchorsAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { forkSessionFromParent, resolveParentForkDecision } from "./session-fork.js";

export async function prepareReplySessionParentFork(params: {
  agentId: string;
  alreadyForked: boolean;
  config: OpenClawConfig;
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
  const { sessionId } = params.sessionEntry;
  if (
    sessionId !== parentEntry.sessionId &&
    params.readEntry(params.sessionKey)?.sessionId === sessionId
  ) {
    const facts = await readSessionTranscriptAnchorsAsync(
      {
        agentId: params.agentId,
        storePath: params.storePath,
        sessionKey: params.sessionKey,
        sessionId,
      },
      { entryIds: [], includeSession: true, includeHeader: true, includeMessagePresence: true },
    );
    const header = findSessionTranscriptHeader([facts.header]);
    if (
      facts.session?.sessionId === sessionId &&
      facts.messagePresence &&
      header?.id === sessionId &&
      header.parentSession === undefined &&
      !header.inheritedThrough?.length
    ) {
      assertCurrentSessionTranscriptHeader(header);
      return params.sessionEntry;
    }
  }
  const forkParams = {
    config: params.config,
    parentSessionKey: params.parentSessionKey,
    parentEntry,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    targetSessionId: params.sessionEntry.sessionId,
    storePath: params.storePath,
  };
  const decision = await resolveParentForkDecision(forkParams);
  if (decision.status === "skip") {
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
