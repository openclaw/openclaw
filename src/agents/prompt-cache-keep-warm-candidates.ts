import type { TranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import { classifySessionKeyShape, resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { isPromptCacheKeepWarmSessionKey } from "../sessions/prompt-cache-recovery.js";
import type { SessionRowChange } from "../sessions/session-row-changes.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { CompactionResult } from "./runtime/index.js";

/**
 * Keep-warm candidates: sessions whose transcript changed recently, with the plan derived the
 * last time their stored facts were read. Cron maintenance notes changes here synchronously;
 * the keep-warm pass (`prompt-cache-keep-warm.ts`, loaded lazily) reads and pings.
 */

/** Longer lifetimes already cover ordinary breaks; a read does not restart a 12h clock. */
export const MAX_WARM_TTL_MS = 60 * 60_000;
const MIN_WARM_TTL_MS = 5 * 60_000;

export type PromptCacheKeepWarmCandidate = {
  agentId: string;
  sessionKey: string;
  storePath: string;
  dueAtMs: number;
};

/**
 * An idle summary keep-warm generated while the session's cache was warm. The next request
 * boundary takes it and commits it only if the cache has gone cold after `expiresAt` and the
 * original transcript prefix survives. Memory only: a restart loses it.
 */
export type PromptCacheIdleCompaction = {
  source: TranscriptEntryAnchor;
  route: { provider: string; model: string; authProfileId?: string };
  expiresAt: number;
  endedAt: number;
  result: CompactionResult;
  applicationAttempted?: true;
};

export const promptCacheKeepWarmState = resolveGlobalSingleton(
  Symbol.for("openclaw.promptCacheKeepWarm"),
  () => ({
    candidates: new Map<string, PromptCacheKeepWarmCandidate>(),
    providerBackoffUntil: new Map<string, number>(),
    held: new Map<string, PromptCacheIdleCompaction>(),
    recovered: false,
  }),
);

/** Ping k is due one lead before the lifetime its previous request started ends. */
export function resolvePromptCacheKeepWarmLeadMs(ttlMs: number): number {
  return Math.min(120_000, Math.max(60_000, ttlMs / 10));
}

export function promptCacheKeepWarmCandidateKey(agentId: string, sessionKey: string): string {
  return `${agentId}\u0000${sessionKey}`;
}

/**
 * A transcript change means a new request on the session: its plan re-anchors. The first ping
 * of any tier is at least a short lifetime away, so the read waits until then. Returns the
 * candidate's wake time.
 */
export function notePromptCacheKeepWarmChange(
  change: SessionRowChange,
  now: number,
): number | undefined {
  if ("all" in change || change.scope !== "transcript" || !change.storePath) {
    return undefined;
  }
  const { sessionKey, storePath } = change;
  if (!isPromptCacheKeepWarmSessionKey(sessionKey)) {
    return undefined;
  }
  // This runs inside committed-fact installation, where a throw fences every reader of the
  // commit. Transcript receipts for `global` and legacy keys name no agent; they get no ping.
  if (!change.agentId && classifySessionKeyShape(sessionKey) !== "agent") {
    return undefined;
  }
  const agentId = change.agentId ?? resolveAgentIdFromSessionKey(sessionKey);
  const key = promptCacheKeepWarmCandidateKey(agentId, sessionKey);
  const dueAtMs = now + MIN_WARM_TTL_MS - resolvePromptCacheKeepWarmLeadMs(MAX_WARM_TTL_MS);
  promptCacheKeepWarmState.candidates.set(key, { agentId, sessionKey, storePath, dueAtMs });
  return dueAtMs;
}

/** Earliest candidate wake, or Infinity. */
export function nextPromptCacheKeepWarmDueAtMs(): number {
  let next = Infinity;
  for (const candidate of promptCacheKeepWarmState.candidates.values()) {
    next = Math.min(next, candidate.dueAtMs);
  }
  return next;
}
