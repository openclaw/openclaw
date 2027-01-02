import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import { preparedSessionTargetRelation } from "../config/sessions/prepared-session-store.js";
import type { captureSessionModelContextView } from "../config/sessions/session-model-context-view.js";
import { readCommittedTranscriptPrefix } from "../config/sessions/session-transcript-authority.js";
import type { TranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import { sameSessionTranscriptStorePath } from "../config/sessions/transcript-store-identity.js";
import {
  sessionModelContextMemoryOwner,
  type SessionTranscriptTargetBinding,
} from "../config/sessions/transcript-target-binding.js";
import { getSqliteDatabaseAdmissionIdentityForPath } from "../infra/sqlite-database-admission.js";
import { classifySessionKeyShape, resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { isPromptCacheKeepWarmSessionKey } from "../sessions/prompt-cache-recovery.js";
import type { SessionRowChange } from "../sessions/session-row-changes.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { runOutsideStoreWriterContext } from "../shared/store-writer-queue.js";
import type { CompactionResult } from "./runtime/index.js";

export const MAX_WARM_TTL_MS = 60 * 60_000;
/** The shortest lifetime the scheduler's first wake after a settled turn can still warm. */
export const MIN_WARM_TTL_MS = 5 * 60_000;

export type ServedAccount = { authProfileId?: string; keyHash?: string };
export type ServedRoute = {
  provider: string;
  model: string;
  fastMode?: Exclude<FastMode, "auto">;
} & ServedAccount;

export type PromptCacheKeepWarmCandidate = {
  agentId: string;
  sessionKey: string;
  storePath: string;
  dueAtMs: number;
  forgetAtMs?: number;
  waitsWith?: string;
};

type SummarizedPrefix = {
  source: TranscriptEntryAnchor;
  earlierGenerations?: ReadonlySet<string>;
};

export type PromptCacheIdleCompaction = SummarizedPrefix & {
  route: { provider: string; model: string; authProfileId?: string };
  expiresAt: number;
  endedAt: number;
  result: CompactionResult;
  applicationAttempted?: true;
  /**
   * A memory-notes attempt for the history it replaces is still open; until then only this process
   * holds it. Earlier versions stored a summary first, so a restored one gets one more attempt
   * before it replaces an active chat's history.
   */
  notesDue?: true | "return" | "restored";
  pendingAppend?: { itemId: string; before: ReturnType<typeof captureSessionModelContextView> };
  /** The session row that stores it while held. */
  row?: { agentId: string; sessionKey: string; storePath: string };
};

/** One summary request at the provider: the history it covers and when it ended. */
type SummaryRequest = {
  throughEntryId: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  ended: Promise<void>;
  end: () => void;
};

/** The history a summary request replaces: its size, and the first message kept beside it. */
export type SummaryCut = Pick<SummaryRequest, "firstKeptEntryId" | "tokensBefore">;

/** A summary being written in the background for one chat. */
export type BackgroundSummary = {
  route: { provider: string; model: string };
  /** The summary request now at the provider; absent while one is queued. */
  sent?: SummaryRequest;
  /** When the provider last sent part of the summary. */
  progressedAt?: number;
  /** Settles when the idle summary ends; absent without a running one. */
  idle?: Promise<void>;
  /** An early summary runs, or continues once the idle one ends. */
  early?: true;
  notesUnclaimed?: true;
  /** A turn waits to apply it, so it stays usable beside that turn's message. */
  awaited?: true;
  signal: AbortSignal;
  /** Runs when an attempt is queued, and again with its history size once its model call starts. */
  onAttempt: (throughEntryId: string, cut?: SummaryCut) => void;
  onProgress: () => void;
  /** Ends one writer; the summary is done once neither is left. */
  end: (writer: "idle" | "early") => void;
  cancel: () => void;
  /** Cancels the summary when its chat was reset or deleted. */
  cancelIfReplaced: () => void;
  done: Promise<void>;
};

/** Records that a summary request reached the provider, or without one that the last one ended. */
export function trackSummaryRequest(
  owner: { sent?: SummaryRequest },
  request?: SummaryCut & Pick<SummaryRequest, "throughEntryId">,
) {
  const previous = owner.sent;
  if (request) {
    const { promise: ended, resolve: end } = Promise.withResolvers<void>();
    owner.sent = { ...request, ended, end };
  } else {
    delete owner.sent;
  }
  previous?.end();
}

type PreparedSlot = {
  target: SessionTranscriptTargetBinding;
  databasePath?: string;
  idle?: PromptCacheIdleCompaction;
  /** A replacement is being written, so the slot outlives the summary it still holds. */
  replacing?: boolean;
  writing?: SummarizedPrefix;
};

type SessionKeyChange = Extract<SessionRowChange, { sessionKey: string }>;

function changedAgentId({ agentId, sessionKey }: SessionKeyChange) {
  return (
    agentId ??
    (classifySessionKeyShape(sessionKey) === "agent"
      ? resolveAgentIdFromSessionKey(sessionKey)
      : undefined)
  );
}

function followPrefix(prefix: SummarizedPrefix, change: SessionRowChange) {
  const identity = getSqliteDatabaseAdmissionIdentityForPath(prefix.source.storePath)?.key;
  const committed =
    identity &&
    readCommittedTranscriptPrefix(change, prefix.source, identity.slice("file:".length));
  if (committed) {
    prefix.earlierGenerations = new Set([
      ...(prefix.earlierGenerations ?? []),
      prefix.source.generation,
    ]);
    prefix.source = { ...prefix.source, generation: committed.generation };
  }
  return Boolean(committed);
}

// A summary no longer held leaves its session row too.
function release(idle: PromptCacheIdleCompaction) {
  if (idle.row) {
    void runOutsideStoreWriterContext(() =>
      import("./prompt-cache-idle-summary-store.js").then(({ releaseIdleSummary }) =>
        releaseIdleSummary(idle),
      ),
    );
  }
}

class HeldIdleCompactions {
  readonly #prepared = new Map<string, Set<PreparedSlot>>();
  readonly #appends = new Map<string, Set<PromptCacheIdleCompaction>>();

  #slot(key: string, target: SessionTranscriptTargetBinding, databasePath?: string) {
    for (const slot of this.#prepared.get(key) ?? []) {
      if (
        preparedSessionTargetRelation(slot.target, target, slot.databasePath, databasePath) ===
        "current"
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
    const idle = target && this.#slot(key, target)?.idle;
    return idle?.pendingAppend ? undefined : idle;
  }

  #remove(key: string, slot: PreparedSlot) {
    const slots = this.#prepared.get(key);
    if (slots?.delete(slot) && slots.size === 0) {
      this.#prepared.delete(key);
    }
  }

  follow(change: SessionKeyChange) {
    const agentId = changedAgentId(change);
    const keys = agentId
      ? [promptCacheKeepWarmCandidateKey(agentId, change.sessionKey)]
      : new Set(
          [...this.#prepared.keys(), ...this.#appends.keys()].filter((key) =>
            key.endsWith(promptCacheKeepWarmCandidateKey("", change.sessionKey)),
          ),
        );
    for (const key of keys) {
      const summaries = new Set(this.#appends.get(key));
      for (const { idle, writing } of this.#prepared.get(key) ?? []) {
        if (writing) {
          followPrefix(writing, change);
        }
        if (idle) {
          summaries.add(idle);
        }
      }
      for (const idle of summaries) {
        if (followPrefix(idle, change) && idle.row && !idle.pendingAppend) {
          void runOutsideStoreWriterContext(() =>
            import("./prompt-cache-idle-summary-store.js").then(({ persistIdleSummary }) =>
              this.#holds(key, idle) ? persistIdleSummary(idle) : undefined,
            ),
          );
        }
      }
    }
  }

  #holds(key: string, idle: PromptCacheIdleCompaction) {
    return [...(this.#prepared.get(key) ?? [])].some((slot) => slot.idle === idle);
  }

  prepare(
    key: string,
    target: SessionTranscriptTargetBinding,
    databasePath?: string,
    source?: TranscriptEntryAnchor,
  ) {
    const slots = this.#prepared.get(key) ?? new Set<PreparedSlot>();
    const previous = this.#slot(key, target, databasePath);
    const replaced = previous?.idle;
    const slot: PreparedSlot = {
      target,
      databasePath,
      idle: replaced,
      replacing: true,
      ...(source ? { writing: { source } } : {}),
    };
    if (previous) {
      slots.delete(previous);
    }
    slots.add(slot);
    this.#prepared.set(key, slots);
    return {
      prefix: slot.writing,
      hold: (idle: PromptCacheIdleCompaction) => {
        const current = this.get(key, target);
        if (
          this.#prepared.get(key)?.has(slot) &&
          (!current || (current === replaced && !current.pendingAppend))
        ) {
          slot.idle = idle;
        }
      },
      [Symbol.dispose]: () => {
        slot.replacing = false;
        delete slot.writing;
        if (!slot.idle) {
          this.#remove(key, slot);
        }
      },
    };
  }

  discard(key: string, idle: PromptCacheIdleCompaction, keepRow = false) {
    for (const slot of this.#prepared.get(key) ?? []) {
      if (slot.idle === idle) {
        if (slot.replacing) {
          slot.idle = undefined;
        } else {
          this.#remove(key, slot);
        }
        if (!keepRow) {
          release(idle);
        }
        return;
      }
    }
  }

  clear() {
    this.#prepared.clear();
  }

  forgetRemoved(key: string, storePath: string) {
    for (const slot of this.#prepared.get(key) ?? []) {
      if (
        [slot.target.storePath, slot.databasePath].some((path) =>
          sameSessionTranscriptStorePath(path, storePath),
        ) &&
        !slot.idle?.pendingAppend
      ) {
        this.#remove(key, slot);
      }
    }
  }

  beginAppend(
    idle: PromptCacheIdleCompaction,
    pending: NonNullable<PromptCacheIdleCompaction["pendingAppend"]>,
  ) {
    idle.applicationAttempted = true;
    idle.pendingAppend = pending;
    const key = promptCacheKeepWarmCandidateKey(idle.source.agentId, idle.source.sessionKey);
    const appends = this.#appends.get(key) ?? new Set<PromptCacheIdleCompaction>();
    appends.add(idle);
    this.#appends.set(key, appends);
  }

  settleAppend(idle: PromptCacheIdleCompaction, discard = false) {
    const key = promptCacheKeepWarmCandidateKey(idle.source.agentId, idle.source.sessionKey);
    const appends = this.#appends.get(key);
    if (appends?.delete(idle) && appends.size === 0) {
      this.#appends.delete(key);
    }
    delete idle.pendingAppend;
    if (discard) {
      this.discard(key, idle);
    }
  }

  retireRotated(key: string, current: SessionTranscriptTargetBinding, databasePath?: string) {
    for (const slot of this.#prepared.get(key) ?? []) {
      if (
        (databasePath ||
          (sessionModelContextMemoryOwner in current &&
            sessionModelContextMemoryOwner in slot.target)) &&
        !slot.idle?.pendingAppend &&
        preparedSessionTargetRelation(slot.target, current, slot.databasePath, databasePath) ===
          "rotated"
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
    summaries: new Map<string, BackgroundSummary>(),
    /** Chats whose last early summary was unusable, by the time of the next attempt. */
    earlyPausedUntil: new Map<string, number>(),
    nearHistoryGuard: new Set<string>(),
    owedNotes: new Set<string>(),
    notedSkips: new Map<string, string>(),
    served: new Map<string, { route: ServedRoute; at: number }>(),
    recoverAtMs: 0,
    recoverUntilMs: 0,
    unreadStores: new Set<{ agentId: string; storePath: string }>(),
  }),
);

export function cancelSummaries(): void {
  for (const summary of promptCacheKeepWarmState.summaries.values()) {
    summary.cancel();
  }
}

export function noteServedRoute(key: string, route: ServedRoute, now: number): void {
  const { served } = promptCacheKeepWarmState;
  for (const [other, { at }] of served) {
    if (now - at > MAX_WARM_TTL_MS) {
      served.delete(other);
    }
  }
  served.set(key, { route, at: now });
}

export function clearPromptCacheKeepWarmState(): void {
  cancelSummaries();
  for (const [key, candidate] of promptCacheKeepWarmState.candidates) {
    if (candidate.dueAtMs !== Infinity) {
      promptCacheKeepWarmState.candidates.delete(key);
    }
  }
  promptCacheKeepWarmState.held.clear();
  promptCacheKeepWarmState.nearHistoryGuard.clear();
  promptCacheKeepWarmState.owedNotes.clear();
  promptCacheKeepWarmState.notedSkips.clear();
  promptCacheKeepWarmState.served.clear();
  promptCacheKeepWarmState.recoverAtMs = 0;
}

export function resolvePromptCacheKeepWarmLeadMs(ttlMs: number): number {
  return Math.min(120_000, Math.max(60_000, ttlMs / 10));
}

export function promptCacheKeepWarmCandidateKey(agentId: string, sessionKey: string): string {
  return `${agentId}\u0000${sessionKey}`;
}

export function notePromptCacheKeepWarmChange(
  change: SessionRowChange,
  now: number,
): number | undefined {
  if ("all" in change) {
    return undefined;
  }
  if (change.scope === "transcript") {
    promptCacheKeepWarmState.held.follow(change);
  }
  const { sessionKey, storePath, facts } = change;
  const agentId = changedAgentId(change);
  if (!agentId) {
    return undefined;
  }
  if (
    facts?.kind === "removed" ||
    (facts && "lifecycleChanged" in facts && facts.lifecycleChanged)
  ) {
    promptCacheKeepWarmState.summaries
      .get(promptCacheKeepWarmCandidateKey(agentId, sessionKey))
      ?.cancelIfReplaced();
  }
  if (facts?.kind === "removed" && storePath) {
    promptCacheKeepWarmState.held.forgetRemoved(
      promptCacheKeepWarmCandidateKey(agentId, sessionKey),
      storePath,
    );
  }
  if (change.scope !== "transcript" || !storePath) {
    return undefined;
  }
  if (!isPromptCacheKeepWarmSessionKey(sessionKey)) {
    return undefined;
  }
  const key = promptCacheKeepWarmCandidateKey(agentId, sessionKey);
  const dueAtMs = now + MIN_WARM_TTL_MS - resolvePromptCacheKeepWarmLeadMs(MAX_WARM_TTL_MS);
  promptCacheKeepWarmState.candidates.set(key, { agentId, sessionKey, storePath, dueAtMs });
  return dueAtMs;
}

export function nextPromptCacheKeepWarmDueAtMs(): number {
  let next = Infinity;
  for (const candidate of promptCacheKeepWarmState.candidates.values()) {
    next = Math.min(next, candidate.dueAtMs);
  }
  return next;
}
