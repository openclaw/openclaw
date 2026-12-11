import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString as readNonEmptyString } from "@openclaw/normalization-core/string-coerce";
import { buildSessionsYieldContextMessage } from "../agents/sessions-yield-context.js";
import { makeZeroUsageSnapshot } from "../agents/usage.js";
import {
  appendTranscriptMessage,
  appendTranscriptMessages,
  appendSessionTranscriptReport,
  bindSessionTranscriptStoreScope,
  isSessionTranscriptProjectionUnavailableError,
  loadTranscriptEvents,
  publishTranscriptUpdate,
  persistSessionTranscriptTurn,
  resolveSessionTranscriptRuntimeTarget,
  withTranscriptWriteSequence,
  type TranscriptMessageAppendOptions,
  type TranscriptMessageAppendResult,
  type TranscriptUpdatePayload,
  type SessionTranscriptWriteLockAccessorContext,
  type SessionTranscriptRawDeltaLimits,
  type SessionTranscriptRawDeltaResult,
  type SessionTranscriptVisibleMessageDeltaLimits,
} from "../config/sessions/session-accessor.js";
import { normalizeVisibleDeltaLimits } from "../config/sessions/session-accessor.sqlite-visible-cursor.js";
import type { LockedTranscriptMessageAppendOptions } from "../config/sessions/session-accessor.types.js";
import { getSessionActorStorageBinding } from "../config/sessions/session-actor-storage-binding.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  captureExternalSessionCommitGuard,
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { readLatestTranscriptAssistantTextAsync } from "../config/sessions/session-transcript-assistant-read.js";
import { withSessionTranscriptDeltaReader } from "../config/sessions/session-transcript-delta-read.js";
import { prepareSessionTranscriptHydration } from "../config/sessions/session-transcript-hydration.js";
import { assertLegacyTranscriptPreparation } from "../config/sessions/session-transcript-preparation.js";
import { normalizeRawDeltaLimits } from "../config/sessions/session-transcript-raw-cursor.js";
import {
  validateSessionTranscriptReplaySelection,
  type SessionTranscriptReplayGroup,
  type SessionTranscriptReplaySelection,
} from "../config/sessions/session-transcript-replay.types.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { recordAssistantManagedMediaUrls } from "../config/sessions/transcript-assistant-delivery.js";
import {
  resolveMirroredTranscriptText,
  type SessionTranscriptDeliveryMirror,
} from "../config/sessions/transcript-mirror.js";
import {
  selectVisibleTranscriptEventEntries,
  selectVisibleTranscriptEvents,
} from "../config/sessions/transcript-visible-events.js";
import { withSessionTranscriptWriteAssertion } from "../config/sessions/transcript-write-context.js";
import type {
  LatestAssistantTranscriptText,
  SessionTranscriptAppendResult,
  SessionTranscriptAssistantMessage,
  SessionTranscriptUpdateMode,
} from "../config/sessions/transcript.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readLegacySessionTranscriptCatalogTitle } from "../gateway/session-transcript-catalog.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type { PluginNotice } from "../shared/plugin-notice.js";
import { PLUGIN_NOTICE_KIND } from "../shared/transcript-only-openclaw-assistant.js";
import type { AgentMessage } from "./agent-core.js";
import { projectSessionTranscriptAppendOptions } from "./session-transcript-append-options.js";
import { withProjectedSessionTranscriptWriteLock } from "./session-transcript-lock-runtime.js";
import {
  formatSessionTranscriptMemoryHitKey,
  parseSessionTranscriptMemoryHitKey,
  resolveSessionTranscriptMemoryHitKeyToSessionKeys,
  type ResolveSessionTranscriptMemoryHitKeyParams,
  type SessionTranscriptIdentity,
  type SessionTranscriptMemoryHitIdentity,
  type SessionTranscriptMemoryHitKey,
  type SessionTranscriptMemoryHitKeyParams,
  type SessionTranscriptReadParams,
} from "./session-transcript-memory-hit.js";
import {
  findEquivalentAssistantMessageInRun,
  findLatestEquivalentAssistantMessageId,
  isAgentMessageRecord,
  isDeliveryMirrorAssistantMessage,
} from "./session-transcript-mirror-correlation.js";

export async function filterAnsweredChannelHistory(
  params: Parameters<
    typeof import("../channels/inbound-event/session-transcript-context.runtime.js").filterAnsweredChannelHistory
  >[0],
) {
  const runtime = await import("../channels/inbound-event/session-transcript-context.runtime.js");
  return runtime.filterAnsweredChannelHistory(params);
}

export type {
  TranscriptEntryAnchor,
  TranscriptTurnAdmission,
} from "../config/sessions/session-accessor.js";
export { markDirectChannelUserMessage } from "../sessions/channel-input-origin.js";
export { scopeCommandTranscriptId } from "../config/sessions/command-transcript.js";
export { hasPromptImageInput } from "../media/prompt-image-input.js";
export {
  readSessionTranscriptCatalogPage,
  readSessionTranscriptCatalogTitleAsync,
  type SessionTranscriptCatalogPage,
} from "../gateway/session-transcript-catalog.js";

/** @deprecated Await readSessionTranscriptCatalogTitleAsync. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
export function readSessionTranscriptCatalogTitle(
  params: Parameters<typeof readLegacySessionTranscriptCatalogTitle>[0],
): string | undefined {
  warnPluginSdkDeprecation({
    family: "session-catalog-title",
    method: "readSessionTranscriptCatalogTitle",
    replacement: "readSessionTranscriptCatalogTitleAsync",
  });
  return readLegacySessionTranscriptCatalogTitle(params);
}
export {
  createSessionCatalogGitHubLinker,
  createSessionCatalogSourceActorProjector,
  prepareSessionCatalogGitHubLinker,
  prepareSessionCatalogSourceActorProjector,
} from "../gateway/session-catalog-identity.js";

export {
  formatSessionTranscriptMemoryHitKey,
  parseSessionTranscriptMemoryHitKey,
  resolveSessionTranscriptMemoryHitKeyToSessionKeys,
};
export type {
  ResolveSessionTranscriptMemoryHitKeyParams,
  SessionTranscriptIdentity,
  SessionTranscriptMemoryHitIdentity,
  SessionTranscriptMemoryHitKey,
  SessionTranscriptMemoryHitKeyParams,
  SessionTranscriptReadParams,
};

/** Compose prepared owner assertions; unprepared SDK callbacks retain native transaction visibility. */
export function composeSessionTranscriptWriteAssertion(
  sources: readonly (SessionSourceAssertion | undefined)[],
  check?: (assertSources: () => void) => void,
): SessionSourceAssertion {
  return composeSessionSourceAssertion(sources.map(captureExternalSessionCommitGuard), check, {
    // A plugin's wrapper remains opaque even when all of its children are prepared.
    hasOpaqueCheck: check !== undefined,
    preparedCheck: (assertSources) => assertSources(),
  });
}

export type SessionTranscriptEvent = unknown;

export type SessionTranscriptTargetParams = SessionTranscriptReadParams;

export type { SessionTranscriptReplayGroup };
export type SessionTranscriptReplayGroupsParams = SessionTranscriptTargetParams &
  SessionTranscriptReplaySelection;

/**
 * Read canonical active-branch users and their adjacent runtime/system-update carriers.
 * Results follow requested ID order (duplicates once); absent, non-user, and fenced IDs are omitted.
 * The uncompressed source-byte budget includes carriers and rejects the entire read on overflow.
 */
export async function readSessionTranscriptReplayGroups(
  params: SessionTranscriptReplayGroupsParams,
): Promise<SessionTranscriptReplayGroup[]> {
  const { entryIds, maxBytes, ...target } = params;
  validateSessionTranscriptReplaySelection({ entryIds, maxBytes });
  const selection = { entryIds: [...entryIds], maxBytes };
  const scope = bindSessionTranscriptStoreScope(target);
  return withSessionTranscriptDeltaReader(scope, (reader) => reader.replayGroups(selection));
}

/** Persists a successful yield's private context through the admitted session writer. */
export async function appendSessionYieldContext(
  params: SessionTranscriptTargetParams & {
    config?: OpenClawConfig;
    message: string;
    assertCurrent: () => void;
  },
): Promise<void> {
  const { message, assertCurrent, config, ...scope } = params;
  assertCurrent();
  const target = bindSessionTranscriptStoreScope(scope, config);
  const result = await withSessionTranscriptWriteAssertion(target, assertCurrent, () =>
    appendSessionTranscriptReport(target, {
      kind: "custom",
      customTypes: [],
      selectReport: () =>
        buildSessionsYieldContextMessage(message, { nativeInterruptMarker: true }),
    }),
  );
  if (!result.ok) {
    throw new Error(`Could not persist sessions_yield context: ${result.error.code}`);
  }
}

/** Scoped target and bounds for one raw generation-aware transcript page. */
export type SessionTranscriptRawDeltaParams = SessionTranscriptTargetParams &
  SessionTranscriptRawDeltaLimits;
export type { SessionTranscriptRawDeltaResult };

/** Scoped target, bounds, and fresh-cursor start for one active-path visible-message page. */
export type SessionTranscriptVisibleMessageDeltaParams = Pick<
  SessionTranscriptTargetParams,
  "agentId" | "sessionId" | "sessionKey" | "storePath"
> &
  SessionTranscriptVisibleMessageDeltaLimits;

/** Generation-aware outcome for one bounded visible-message read. */
export type SessionTranscriptVisibleMessageDeltaResult =
  | {
      kind: "page";
      /** Opaque cursor positioned after the last returned visible message. */
      cursor: string;
      /** Ordered active-path message entries selected for this page, oldest first. */
      entries: SessionTranscriptMessageEntry[];
      /** True when another visible message remains after this page. */
      hasMore: boolean;
      /** First unread event size when it cannot fit under maxBytes. */
      requiredBytes?: number;
      /** Stored JSONL bytes represented by entries. */
      serializedBytes: number;
    }
  | {
      kind: "reset";
      /** Fresh opaque cursor; it begins where the read's `start` mode selects. */
      cursor: string;
      /**
       * Stable discontinuity that invalidated the supplied cursor:
       * `anchor_missing` (the last returned entry left the active path, for example
       * after a branch change or rewrite), `anchor_moved` (it changed position),
       * `generation_mismatch` (the transcript was replaced), `invalid_cursor`
       * (malformed or altered), `scope_mismatch` (another agent or session), or
       * `session_reset` (reset-window cursors only: a newer same-session reset
       * closed the window being drained).
       */
      reason:
        | "anchor_missing"
        | "anchor_moved"
        | "generation_mismatch"
        | "invalid_cursor"
        | "scope_mismatch"
        | "session_reset";
    }
  | { kind: "unavailable"; reason: "projection_rebuilding" }
  | { kind: "missing" };

export type SessionTranscriptMessageEntry = {
  /** Stable transcript event id for this message entry. */
  entryId: string;
  /** Parent id after active-branch normalization; null when this is a visible root. */
  parentId: string | null;
  /**
   * Ordered read metadata, not a resumable cursor. Delta reads report the one-based
   * active-path message ordinal; full reads report the original transcript line.
   */
  seq: number;
  /** Agent message payload as persisted by the runtime. */
  message: AgentMessage;
  /** Convenience mirror of message.role. */
  role: AgentMessage["role"];
  /** Entry timestamp recorded by the transcript store, when present. */
  createdAt?: string;
  /** Message idempotency key, when the persisted message has one. */
  idempotencyKey?: string;
  /** Entry id this message replaced when a transcript rewrite re-appended it. */
  supersedesEntryId?: string;
};

export type SessionTranscriptTarget = SessionTranscriptIdentity & {
  targetKind: "runtime-session";
};

export type SessionTranscriptAppendMessageParams<TMessage> = SessionTranscriptTargetParams &
  TranscriptMessageAppendOptions<TMessage>;

export type SessionTranscriptAppendMessagesParams<TMessage> = SessionTranscriptTargetParams & {
  config?: TranscriptMessageAppendOptions<TMessage>["config"];
  cwd?: string;
  messages: readonly Omit<
    TranscriptMessageAppendOptions<TMessage>,
    | "config"
    | "cwd"
    | "parentId"
    | "preparation"
    | "prepareMessageAfterIdempotencyCheck"
    | "useRawWhenLinear"
  >[];
};

export type SessionTranscriptStrictMessageAppendResult<TMessage> =
  | { kind: "result"; result: TranscriptMessageAppendResult<TMessage> }
  | { kind: "suppressed" }
  | { kind: "rejected"; reason: "session-rebound" };

export type SessionTranscriptAssistantMirrorAppendParams = SessionTranscriptReadParams & {
  config?: OpenClawConfig;
  /** A plugin notice keeps the row out of model replay; clients may render its data natively. */
  deliveryMirror?: SessionTranscriptDeliveryMirror | PluginNotice;
  expectedLifecycleRevision?: string;
  expectedWriterRunId?: string;
  idempotencyKey?: string;
  /** Producing run for queued finals; correlation still requires matching stored text. */
  sourceRunId?: string;
  mediaUrls?: string[];
  signal?: AbortSignal;
  text?: string;
  updateMode?: SessionTranscriptUpdateMode;
};

export type SessionTranscriptWriteLockParams = SessionTranscriptTargetParams & {
  config?: TranscriptMessageAppendOptions<unknown>["config"];
};

export type SessionTranscriptWriteLockContext = {
  appendMessage: <TMessage>(
    options: Omit<LockedTranscriptMessageAppendOptions<TMessage>, "config">,
  ) => Promise<TranscriptMessageAppendResult<TMessage> | undefined>;
  publishUpdate: (update?: TranscriptUpdatePayload) => Promise<void>;
  readEvents: () => Promise<SessionTranscriptEvent[]>;
  /** Exact-key facts from this captured transcript; never another session or store. */
  readMessageFacts: SessionTranscriptWriteLockAccessorContext["readMessageFacts"];
  target: SessionTranscriptTarget;
};

/** Optimistic transcript operations; each accepted append commits independently. */
export type SessionTranscriptWriteContext = Omit<
  SessionTranscriptWriteLockContext,
  "appendMessage"
> & {
  appendMessage: <TMessage>(
    options: Omit<
      LockedTranscriptMessageAppendOptions<TMessage>,
      | "config"
      | "prepareMessageAfterIdempotencyCheck"
      | "prepareMessageAfterIdempotencyCheckAsync"
      | "beforeFreshMessageCommit"
    >,
  ) => Promise<TranscriptMessageAppendResult<TMessage> | undefined>;
};

type SessionTranscriptMirrorAppendResult =
  | { ok: true; messageId: string }
  | Extract<SessionTranscriptAppendResult, { ok: false }>;

/**
 * Resolves the public identity for a transcript without returning its file path.
 */
export async function resolveSessionTranscriptIdentity(
  params: SessionTranscriptReadParams,
): Promise<SessionTranscriptIdentity> {
  const target = await resolveSessionTranscriptRuntimeTarget(params);
  const agentId = normalizeAgentId(target.agentId);
  return {
    agentId,
    memoryKey: formatSessionTranscriptMemoryHitKey({ agentId, sessionId: target.sessionId }),
    sessionId: target.sessionId,
    sessionKey: target.sessionKey,
  };
}

/**
 * Resolves the public target for transcript operations without exposing the
 * current storage path as identity.
 */
export async function resolveSessionTranscriptTarget(
  params: SessionTranscriptTargetParams,
): Promise<SessionTranscriptTarget> {
  return {
    ...(await resolveSessionTranscriptIdentity(params)),
    targetKind: "runtime-session",
  };
}

/**
 * Reads transcript events by public session identity instead of file path.
 */
export async function readSessionTranscriptEvents(
  params: SessionTranscriptTargetParams,
): Promise<SessionTranscriptEvent[]> {
  return await loadTranscriptEvents(bindSessionTranscriptStoreScope(params));
}

/** Reads one bounded raw page; the opaque cursor survives append and resets after replacement. */
export async function readSessionTranscriptRawDelta(
  params: SessionTranscriptRawDeltaParams,
): Promise<SessionTranscriptRawDeltaResult> {
  const { cursor, maxBytes, maxEvents, ...target } = params;
  const scope = bindSessionTranscriptStoreScope(target);
  normalizeRawDeltaLimits({ maxBytes, maxEvents });
  return withSessionTranscriptDeltaReader(scope, (reader) =>
    reader.raw({
      ...(cursor !== undefined ? { cursor } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      ...(maxEvents !== undefined ? { maxEvents } : {}),
    }),
  );
}

/**
 * Reads one bounded active-path page that resumes appends and resets after discontinuities.
 * `start: "reset-window"` begins fresh cursors at the latest reset's retained tail.
 */
export async function readSessionTranscriptVisibleMessageDelta(
  params: SessionTranscriptVisibleMessageDeltaParams,
): Promise<SessionTranscriptVisibleMessageDeltaResult> {
  const { cursor, maxBytes, maxMessages, start, ...target } = params;
  const scope = bindSessionTranscriptStoreScope(target);
  normalizeVisibleDeltaLimits({ maxBytes, maxMessages, start });
  let result: import("../config/sessions/session-accessor.sqlite-contract.js").SessionTranscriptVisibleMessageDeltaResult;
  try {
    result = await withSessionTranscriptDeltaReader(scope, (reader) =>
      reader.visible({
        ...(cursor !== undefined ? { cursor } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(maxMessages !== undefined ? { maxMessages } : {}),
        ...(start !== undefined ? { start } : {}),
      }),
    );
  } catch (error) {
    if (isSessionTranscriptProjectionUnavailableError(error)) {
      return { kind: "unavailable", reason: "projection_rebuilding" };
    }
    throw error;
  }
  if (result.kind !== "page") {
    return result;
  }
  const { events, ...page } = result;
  return {
    ...page,
    entries: events.flatMap(projectVisibleMessageEntry),
  };
}

/**
 * Reads visible transcript message entries by scoped identity.
 *
 * This is a branch-safe message projection over the current full transcript
 * read. `seq` is ordered read metadata, not a resumable cursor.
 */
export async function readVisibleSessionTranscriptMessageEntries(
  params: SessionTranscriptTargetParams,
): Promise<SessionTranscriptMessageEntry[]> {
  return selectVisibleTranscriptEventEntries(await readSessionTranscriptEvents(params)).flatMap(
    projectVisibleMessageEntry,
  );
}

/**
 * Reads the latest persisted assistant text by scoped identity.
 */
export async function readLatestAssistantTextByIdentity(
  params: SessionTranscriptTargetParams,
): Promise<LatestAssistantTranscriptText | undefined> {
  const scope = bindSessionTranscriptStoreScope(params);
  return readLatestTranscriptAssistantTextAsync(scope);
}

/**
 * Appends a delivery-mirror assistant message through the SQLite transcript accessor.
 */
export async function appendAssistantMirrorMessageByIdentity(
  params: SessionTranscriptAssistantMirrorAppendParams,
): Promise<SessionTranscriptMirrorAppendResult> {
  params.signal?.throwIfAborted();
  const text = resolveMirroredTranscriptText({
    ...(params.mediaUrls !== undefined ? { mediaUrls: params.mediaUrls } : {}),
    ...(params.text !== undefined ? { text: params.text } : {}),
  });
  if (!text) {
    return { ok: false, reason: "empty message" };
  }
  let message = createAssistantMirrorMessage({
    ...(params.deliveryMirror !== undefined ? { deliveryMirror: params.deliveryMirror } : {}),
    ...(params.idempotencyKey !== undefined ? { idempotencyKey: params.idempotencyKey } : {}),
    mediaUrls: params.mediaUrls,
    text,
  });
  const sourceRunId = params.sourceRunId;
  const scope = bindSessionTranscriptStoreScope(params, params.config);
  return await withTranscriptWriteSequence(scope, async (locked) => {
    const memory = getSessionActorStorageBinding(scope);
    params.signal?.throwIfAborted();
    const currentEntry = memory
      ? memory.actor.snapshot(memory.authority)?.entry
      : await readSessionEntryReadOnlyInWorker(
          scope,
          () => {
            params.signal?.throwIfAborted();
          },
          undefined,
          sessionStoreLane,
        );
    if (!currentEntry?.sessionId) {
      return { ok: false, reason: "missing active session", code: "blocked" };
    }
    if (params.sessionId && currentEntry.sessionId !== params.sessionId) {
      return { ok: false, reason: "session changed", code: "session-rebound" };
    }
    // A plugin notice is identified by its data, not its text, so it never folds into a match.
    const latestEquivalentAssistantId =
      !params.idempotencyKey &&
      params.deliveryMirror?.kind !== PLUGIN_NOTICE_KIND &&
      isDeliveryMirrorAssistantMessage(message)
        ? findLatestEquivalentAssistantMessageId(
            selectVisibleTranscriptEvents(await locked.readEvents()),
            message,
          )
        : undefined;
    if (latestEquivalentAssistantId) {
      return {
        ok: true,
        messageId: latestEquivalentAssistantId,
      };
    }
    if (params.deliveryMirror?.kind === "channel-final" && params.idempotencyKey) {
      const key = params.idempotencyKey.trim();
      const facts = await locked.readMessageFacts({ idempotencyKeys: [key], sourceRunId });
      const authored = createAssistantMirrorMessage({ text: params.text ?? "" });
      let sourceAssistantMessageId: string | undefined;
      if (facts.existingIdempotencyKeys.has(key)) {
        // Keep the writer's original correlation while normal append still checks the payload.
        const stored = facts.messagesByIdempotencyKey.get(key);
        const marker = isRecord(stored) ? stored.openclawDeliveryMirror : undefined;
        if (isRecord(marker) && typeof marker.sourceAssistantMessageId === "string") {
          sourceAssistantMessageId = marker.sourceAssistantMessageId;
        }
      } else if (sourceRunId) {
        sourceAssistantMessageId = findEquivalentAssistantMessageInRun(
          facts.sourceEvents ?? [],
          authored,
          sourceRunId,
        );
      } else {
        let events: readonly SessionTranscriptEvent[];
        if (memory) {
          events = selectVisibleTranscriptEvents(await locked.readEvents());
        } else {
          try {
            const latest = await prepareSessionTranscriptHydration(
              {
                ...scope,
                agentId: scope.agentId ?? resolveAgentIdFromSessionKey(scope.sessionKey),
                sessionId: currentEntry.sessionId,
              },
              undefined,
              params.signal,
              sessionStoreLane,
            ).readLatestActiveMessage();
            events = latest ? [latest.event] : [];
          } catch (error) {
            if (!isSessionTranscriptProjectionUnavailableError(error)) {
              throw error;
            }
            events = selectVisibleTranscriptEvents(await locked.readEvents());
          }
        }
        sourceAssistantMessageId = findLatestEquivalentAssistantMessageId(events, authored, true);
      }
      const correlatedMessage = {
        ...message,
        ...(sourceRunId ? { __openclaw: { runId: sourceRunId } } : {}),
        openclawDeliveryMirror: {
          kind: "channel-final",
          ...(params.deliveryMirror.sourceMessageId !== undefined
            ? { sourceMessageId: params.deliveryMirror.sourceMessageId }
            : {}),
          ...(sourceAssistantMessageId !== undefined ? { sourceAssistantMessageId } : {}),
        },
      };
      message = correlatedMessage;
    }
    params.signal?.throwIfAborted();
    const appendResult = await locked.appendMessage({
      ...(params.config !== undefined ? { config: params.config } : {}),
      ...(params.idempotencyKey ? { idempotencyLookup: "scan" as const } : {}),
      message,
    });
    if (!appendResult) {
      return { ok: false, reason: "message skipped", code: "blocked" };
    }
    if (params.updateMode !== "none" && appendResult.appended) {
      params.signal?.throwIfAborted();
      await locked.publishUpdate({
        messageId: appendResult.messageId,
      });
    }
    return {
      ok: true,
      messageId: appendResult.messageId,
    };
  });
}

/**
 * Appends an already-canonical transcript message by scoped transcript target.
 * Media-bearing user turns use ordered `message.__openclaw.media` facts; this
 * low-level API does not infer deprecated top-level Media* projections.
 */
export async function appendSessionTranscriptMessageByIdentity<TMessage>(
  params: SessionTranscriptAppendMessageParams<TMessage>,
): Promise<TranscriptMessageAppendResult<TMessage> | undefined> {
  return await appendTranscriptMessage(
    bindSessionTranscriptStoreScope(params, params.config),
    projectSessionTranscriptAppendOptions(params),
  );
}

/** Appends one message while preserving distinct suppression and session-rebind outcomes. */
export async function appendSessionTranscriptMessageByIdentityStrict<TMessage>(
  params: SessionTranscriptAppendMessageParams<TMessage> & {
    runId?: string;
    updateMode?: SessionTranscriptUpdateMode;
    /** @deprecated Use preparation.prepareMessage outside the transaction. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
    prepareMessageAfterIdempotencyCheck?: (message: TMessage) => TMessage | undefined;
    /** Awaited after duplicate detection; undefined suppresses a fresh append. */
    prepareMessageAfterIdempotencyCheckAsync?: (message: TMessage) => Promise<TMessage | undefined>;
  },
): Promise<SessionTranscriptStrictMessageAppendResult<TMessage>> {
  const expectedSessionId = params.sessionId?.trim();
  if (!expectedSessionId) {
    throw new Error("Cannot strictly append a transcript message without an exact session id");
  }
  assertLegacyTranscriptPreparation(params, params);
  const turn = await persistSessionTranscriptTurn(params, {
    ...(params.config ? { config: params.config } : {}),
    ...(params.cwd ? { cwd: params.cwd } : {}),
    expectedSessionId,
    runId: params.runId,
    messages: [
      {
        ...(params.eventId !== undefined ? { eventId: params.eventId } : {}),
        ...(params.expectedTranscript !== undefined
          ? { expectedTranscript: params.expectedTranscript }
          : {}),
        ...(params.expectedMutationAt !== undefined
          ? { expectedMutationAt: params.expectedMutationAt }
          : {}),
        ...(params.appendIntent !== undefined ? { appendIntent: params.appendIntent } : {}),
        ...(params.idempotencyLookup !== undefined
          ? { idempotencyLookup: params.idempotencyLookup }
          : {}),
        message: params.message,
        ...(params.now !== undefined ? { now: params.now } : {}),
        ...(params.parentId !== undefined ? { parentId: params.parentId } : {}),
        ...(params.prepareMessageAfterIdempotencyCheck
          ? {
              prepareMessageAfterIdempotencyCheck: (message: unknown) =>
                params.prepareMessageAfterIdempotencyCheck?.(message as TMessage),
            }
          : {}),
        ...(params.preparation
          ? {
              preparation: {
                ...(params.preparation.prepareMessage
                  ? {
                      prepareMessage: (message: unknown) =>
                        // SAFETY: Preparation receives this caller's supplied message.
                        params.preparation!.prepareMessage!(message as TMessage),
                    }
                  : {}),
                source: params.preparation.source,
              },
            }
          : {}),
        ...(params.prepareMessageAfterIdempotencyCheckAsync || params.beforeFreshMessageCommit
          ? {
              workerPreparation: {
                ...(params.prepareMessageAfterIdempotencyCheckAsync
                  ? {
                      prepareMessageAfterIdempotencyCheckAsync: (message: unknown) =>
                        // SAFETY: Preparation receives this caller's supplied message.
                        params.prepareMessageAfterIdempotencyCheckAsync!(message as TMessage),
                    }
                  : {}),
                beforeFreshMessageCommit: captureExternalSessionCommitGuard(
                  params.beforeFreshMessageCommit,
                ),
              },
            }
          : {}),
        ...(params.useRawWhenLinear !== undefined
          ? { useRawWhenLinear: params.useRawWhenLinear }
          : {}),
      },
    ],
    updateMode: params.updateMode ?? "none",
  });
  if (turn.rejectedReason) {
    return { kind: "rejected", reason: turn.rejectedReason };
  }
  const result = turn.messages[0] as TranscriptMessageAppendResult<TMessage> | undefined;
  return result ? { kind: "result", result } : { kind: "suppressed" };
}

/**
 * Atomically appends one ordered, already-hooked message group. Preparation and
 * normalization finish before SQLite begins; this is the canonical future harness seam.
 */
export async function appendSessionTranscriptMessagesByIdentity<TMessage>(
  params: SessionTranscriptAppendMessagesParams<TMessage>,
): Promise<TranscriptMessageAppendResult<TMessage>[]> {
  return await appendTranscriptMessages(params, {
    config: params.config,
    cwd: params.cwd,
    messages: params.messages.map(projectSessionTranscriptAppendOptions),
  });
}

/**
 * Publishes a transcript update by scoped transcript target.
 * `update.assistantItemIds` retires exact native display occurrences only after
 * their row commits. It is internal provenance, not terminal/run authorization,
 * and must be omitted for independently owned commentary and async rows.
 */
export async function publishSessionTranscriptUpdateByIdentity(
  params: SessionTranscriptTargetParams & { update?: TranscriptUpdatePayload },
): Promise<void> {
  const target = await resolveSessionTranscriptRuntimeTarget(params);
  await publishTranscriptUpdate({ ...params, ...target }, params.update);
}

/**
 * Runs transcript work under the write lock for the resolved scoped target.
 * @deprecated Use withSessionTranscriptWrite and preparation options. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release.
 */
export async function withSessionTranscriptWriteLock<T>(
  params: SessionTranscriptWriteLockParams,
  run: (context: SessionTranscriptWriteLockContext) => Promise<T> | T,
): Promise<T> {
  return await withProjectedSessionTranscriptWriteLock(params, run, (context) => context);
}

/** Runs ordered optimistic writes; captured transcript versions fence later mutations. */
export async function withSessionTranscriptWrite<T>(
  params: SessionTranscriptWriteLockParams,
  run: (context: SessionTranscriptWriteContext) => Promise<T> | T,
): Promise<T> {
  return await withProjectedSessionTranscriptWriteLock(
    params,
    run,
    (context) => context,
    "sequence",
  );
}

/** Copies only the marker's known fields; caller objects may carry more. */
function projectDeliveryMirrorMarker(
  marker: SessionTranscriptDeliveryMirror | PluginNotice,
): Record<string, unknown> {
  if (marker.kind === PLUGIN_NOTICE_KIND) {
    return { kind: marker.kind, pluginId: marker.pluginId, type: marker.type, data: marker.data };
  }
  return {
    kind: marker.kind,
    ...(marker.sourceMessageId !== undefined ? { sourceMessageId: marker.sourceMessageId } : {}),
    ...(marker.kind === "channel-final-suppressed" ? { reason: marker.reason } : {}),
  };
}

function createAssistantMirrorMessage(params: {
  deliveryMirror?: SessionTranscriptDeliveryMirror | PluginNotice;
  idempotencyKey?: string;
  mediaUrls?: string[];
  text: string;
}): SessionTranscriptAssistantMessage {
  const message: SessionTranscriptAssistantMessage = {
    role: "assistant",
    openclawDelivery: { mediaUrls: [] },
    content: [{ type: "text", text: params.text }],
    api: "openai-responses",
    provider: "openclaw",
    model: "delivery-mirror",
    usage: makeZeroUsageSnapshot(),
    stopReason: "stop",
    timestamp: Date.now(),
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    ...(params.deliveryMirror
      ? { openclawDeliveryMirror: projectDeliveryMirrorMarker(params.deliveryMirror) }
      : {}),
  };
  return recordAssistantManagedMediaUrls(message, params.mediaUrls);
}

function projectVisibleMessageEntry(entry: {
  event: SessionTranscriptEvent;
  parentId: string | null;
  seq: number;
}): SessionTranscriptMessageEntry[] {
  const event = entry.event;
  if (!isRecord(event) || event.type !== "message") {
    return [];
  }
  const entryId = readNonEmptyString(event.id);
  const message = event.message;
  if (!entryId || !isAgentMessageRecord(message)) {
    return [];
  }
  const createdAt = readNonEmptyString(event.timestamp);
  const idempotencyKey = readNonEmptyString(message.idempotencyKey);
  const supersedesEntryId = readNonEmptyString(event.supersedesEntryId);
  return [
    {
      entryId,
      parentId: entry.parentId,
      seq: entry.seq,
      message,
      role: message.role,
      ...(createdAt ? { createdAt } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(supersedesEntryId ? { supersedesEntryId } : {}),
    },
  ];
}

export { recordDeliveredCommandExchange } from "../config/sessions/command-transcript.js";
