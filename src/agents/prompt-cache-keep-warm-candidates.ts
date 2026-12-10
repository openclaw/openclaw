import { preparedSessionTargetRelation } from "../config/sessions/prepared-session-store.js";
import type { captureSessionModelContextView } from "../config/sessions/session-model-context-view.js";
import type { TranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import {
  sessionModelContextMemoryOwner,
  type SessionTranscriptTargetBinding,
} from "../config/sessions/transcript-target-binding.js";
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
  pendingAppend?: { itemId: string; before: ReturnType<typeof captureSessionModelContextView> };
};

type PreparedSlot = {
  target: SessionTranscriptTargetBinding | undefined;
  databasePath?: string;
  idle?: PromptCacheIdleCompaction;
};

class HeldIdleCompactions {
  readonly #prepared = new Map<string, Set<PreparedSlot>>();
  readonly #appends = new Map<string, Set<PromptCacheIdleCompaction>>();

  #slot(key: string, target: SessionTranscriptTargetBinding | undefined, databasePath?: string) {
    for (const slot of this.#prepared.get(key) ?? []) {
      if (
        slot.target && target
          ? preparedSessionTargetRelation(
              slot.target,
              target,
              slot.databasePath ?? slot.idle?.source.storePath,
              databasePath,
            ) === "current"
          : slot.target === target
      ) {
        return slot;
      }
    }
    return undefined;
  }

  get(key: string, target: SessionTranscriptTargetBinding | undefined) {
    for (const idle of this.#appends.get(key) ?? []) {
      if (idle.pendingAppend?.before.isBoundTo(target)) {
        return idle;
      }
    }
    const idle = this.#slot(key, target)?.idle;
    return idle?.pendingAppend ? undefined : idle;
  }

  #replace(key: string, slot: PreparedSlot) {
    const slots = this.#prepared.get(key) ?? new Set<PreparedSlot>();
    const previous = this.#slot(key, slot.target, slot.databasePath ?? slot.idle?.source.storePath);
    if (previous) {
      slots.delete(previous);
    }
    slots.add(slot);
    this.#prepared.set(key, slots);
  }

  #remove(key: string, slot: PreparedSlot) {
    const slots = this.#prepared.get(key);
    if (slots?.delete(slot) && slots.size === 0) {
      this.#prepared.delete(key);
    }
  }

  set(
    key: string,
    target: SessionTranscriptTargetBinding | undefined,
    idle: PromptCacheIdleCompaction,
  ) {
    this.#replace(key, { target, idle });
  }

  prepare(key: string, target: SessionTranscriptTargetBinding, databasePath: string) {
    const slot: PreparedSlot = { target, databasePath };
    this.#replace(key, slot);
    return {
      hold: (idle: PromptCacheIdleCompaction) => {
        if (this.#prepared.get(key)?.has(slot) && !this.get(key, target)) {
          slot.idle = idle;
        }
      },
      [Symbol.dispose]: () => {
        if (!slot.idle) {
          this.#remove(key, slot);
        }
      },
    };
  }

  discard(key: string, idle: PromptCacheIdleCompaction) {
    for (const slot of this.#prepared.get(key) ?? []) {
      if (slot.idle === idle) {
        this.#remove(key, slot);
        return;
      }
    }
  }

  clear() {
    this.#prepared.clear();
  }

  beginAppend(
    idle: PromptCacheIdleCompaction,
    pending: NonNullable<PromptCacheIdleCompaction["pendingAppend"]>,
  ) {
    idle.pendingAppend = pending;
    const key = promptCacheKeepWarmCandidateKey(idle.source.agentId, idle.source.sessionKey);
    const appends = this.#appends.get(key) ?? new Set<PromptCacheIdleCompaction>();
    appends.add(idle);
    this.#appends.set(key, appends);
  }

  settleAppend(idle: PromptCacheIdleCompaction) {
    const key = promptCacheKeepWarmCandidateKey(idle.source.agentId, idle.source.sessionKey);
    const appends = this.#appends.get(key);
    if (appends?.delete(idle) && appends.size === 0) {
      this.#appends.delete(key);
    }
    delete idle.pendingAppend;
  }

  retireRotated(key: string, current: SessionTranscriptTargetBinding, databasePath?: string) {
    for (const slot of this.#prepared.get(key) ?? []) {
      if (
        slot.target &&
        (databasePath ||
          (sessionModelContextMemoryOwner in current &&
            sessionModelContextMemoryOwner in slot.target)) &&
        !slot.idle?.pendingAppend &&
        preparedSessionTargetRelation(
          slot.target,
          current,
          slot.databasePath ?? slot.idle?.source.storePath,
          databasePath,
        ) === "rotated"
      ) {
        this.#remove(key, slot);
      }
    }
  }
}

export const promptCacheKeepWarmState = resolveGlobalSingleton(
  Symbol.for("openclaw.promptCacheKeepWarm"),
  () => ({
    candidates: new Map<string, PromptCacheKeepWarmCandidate>(),
    providerBackoffUntil: new Map<string, number>(),
    held: new HeldIdleCompactions(),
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
