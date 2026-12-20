import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { iterateSessionContextMessages } from "../../../packages/agent-core/src/harness/session/session.js";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import type { AgentMessage } from "../../agents/runtime/index.js";
import type { SessionManager } from "../../agents/sessions/session-manager.js";
import { sanitizeTranscriptMessage } from "../../agents/transcript-sanitize.js";
import { makeZeroUsageSnapshot } from "../../agents/usage.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  normalizeAgentId,
  parseAgentSessionKey,
  resolveAgentIdFromSessionKey,
  scopeLegacySessionKeyToAgent,
} from "../../routing/session-key.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../../shared/assistant-display-content.js";
import type { ModelFallbackNotice } from "../../shared/model-fallback-notice.js";
import type { PluginNotice } from "../../shared/plugin-notice.js";
import {
  CRON_DIRECT_DELIVERY_CONTEXT_KIND,
  OPENCLAW_DELIVERY_MIRROR_MODEL,
  OPENCLAW_TRANSCRIPT_ARTIFACT_API,
  OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
  isTranscriptOnlyOpenClawAssistantMessage,
} from "../../shared/transcript-only-openclaw-assistant.js";
import { rethrowIncognitoSessionError } from "../../state/incognito-session-error.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { parseSqliteSessionFileMarker } from "./legacy-sqlite-marker.js";
import { resolveDefaultSessionStorePath, resolveSessionStorePathCore } from "./paths.js";
import {
  createSessionEntryWithTranscript,
  isSessionTranscriptProjectionUnavailableError,
  persistSessionTranscriptTurn,
  updateSessionEntry,
  waitForSessionTranscriptProjection,
  type SessionTranscriptTurnPersistOptions,
  type SessionTranscriptTurnWriteContext,
  type SessionTranscriptTurnExpectedState,
  type TranscriptEntryAnchor,
} from "./session-accessor.js";
import { readTranscriptEventMessage } from "./session-accessor.sqlite-read.js";
import { resolveSqliteSessionKey } from "./session-accessor.sqlite-scope.js";
import {
  MAX_VISIBLE_MESSAGE_MAX_BYTES,
  MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
} from "./session-accessor.sqlite-visible-cursor.js";
import type {
  LatestTranscriptAssistantText,
  SessionTranscriptReadScope,
  SessionTranscriptRuntimeTarget,
} from "./session-accessor.types.js";
import { withSessionActorStorage } from "./session-actor-storage-acquisition.js";
import {
  captureSessionActorStorageOwner,
  getSessionActorStorageBinding,
} from "./session-actor-storage-binding.js";
import { hasSessionContextText } from "./session-context-text-presence.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { withSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import { readActiveTranscriptEntryAnchorAsync } from "./session-transcript-anchor-read.js";
import { readLatestTranscriptAssistantTextAsync } from "./session-transcript-assistant-read.js";
import { prepareSessionTranscriptHydration } from "./session-transcript-hydration.js";
import { findTranscriptEvent } from "./session-transcript-match.js";
import { resolveSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import type {
  SessionLifecycleRevisionExpectation,
  SessionTranscriptTurnLifecyclePatch,
} from "./session-transcript-turn-lifecycle.types.js";
import { projectAssistantTranscriptMirrorIdentity } from "./transcript-assistant-delivery-read.js";
import {
  projectAssistantTranscriptText,
  recordAssistantManagedMediaUrls,
} from "./transcript-assistant-delivery.js";
import {
  applyBeforeMessageWriteToAssistant,
  type AssistantBeforeMessageWrite,
} from "./transcript-assistant-message.js";
import {
  resolveMirroredTranscriptText,
  type SessionTranscriptDeliveryMirror,
  type SubagentCompletionDirectDeliveryMirror,
} from "./transcript-mirror.js";
import type {
  ReadRecentSessionConversationTextOptions,
  ReadRecentSessionConversationTurnOptions,
  SessionRecentConversationTurn,
  SessionRecentConversationText,
} from "./transcript-recent-text.js";
import { streamSessionTranscriptLinesReverse } from "./transcript-stream.js";
import { captureOwnedTranscriptWriteAssertion } from "./transcript-write-context.js";

type SessionTranscriptAppendTarget = {
  agentId?: string;
  sessionId: string;
  sessionKey: string;
  storePath: string;
};

export type SessionTranscriptAppendResult =
  | {
      ok: true;
      target: SessionTranscriptAppendTarget;
      messageId: string;
      anchor?: TranscriptEntryAnchor;
    }
  | {
      ok: false;
      reason: string;
      code?: "blocked" | "session-rebound";
    };

export type SessionTranscriptUpdateMode = "inline" | "file-only" | "none";
type InternalSessionTranscriptDeliveryMirror =
  | SessionTranscriptDeliveryMirror
  | SubagentCompletionDirectDeliveryMirror
  | {
      kind: "message-tool-source-reply";
      final: boolean;
      sourceTurnId?: string;
      toolCallId?: string;
    }
  | {
      kind: typeof CRON_DIRECT_DELIVERY_CONTEXT_KIND;
    }
  | PluginNotice
  | (Pick<ModelFallbackNotice, "kind" | "runId"> & { phase: "retry" | "speed" })
  | ModelFallbackNotice;

export type SessionTranscriptAssistantMessage = Parameters<SessionManager["appendMessage"]>[0] & {
  role: "assistant";
  [ASSISTANT_DISPLAY_CONTENT_FIELD]?: Array<Record<string, unknown>>;
};

export type { SessionRecentConversationText } from "./transcript-recent-text.js";

type ReadRecentSessionConversationTextParams = ReadRecentSessionConversationTextOptions & {
  agentId: string;
  sessionKey: string;
  storePath?: string;
};

class SessionTranscriptAgentScopeMismatchError extends Error {
  readonly code = "SESSION_TRANSCRIPT_AGENT_SCOPE_MISMATCH";

  constructor(
    readonly agentId: string,
    readonly sessionKeyAgentId: string,
  ) {
    super(
      `Session transcript agent scope mismatch: explicit agent "${agentId}" does not match session key agent "${sessionKeyAgentId}".`,
    );
    this.name = "SessionTranscriptAgentScopeMismatchError";
  }
}

export type LatestAssistantTranscriptText = LatestTranscriptAssistantText;

function parseAssistantTranscriptText(line: string): LatestAssistantTranscriptText | undefined {
  const { id, message } = JSON.parse(line) as {
    id?: unknown;
    message?: unknown;
  };
  if (isTranscriptOnlyOpenClawAssistantMessage(message)) {
    return undefined;
  }
  return projectAssistantTranscriptText(message, id);
}

async function readRecentUserAssistantTextFromSqliteTranscript(
  scope: SessionTranscriptReadScope,
  assertCurrent: () => void,
  options: ReadRecentSessionConversationTurnOptions = {},
): Promise<SessionRecentConversationTurn[]> {
  try {
    const { readRecentSessionConversationTextAsync } =
      await import("../../gateway/session-transcript-readers.js");
    const { readRestoredSessionTranscript } = await import("./session-cold-storage-read.js");
    return await readRestoredSessionTranscript(
      scope,
      () => readRecentSessionConversationTextAsync(scope, options),
      { assertCurrent },
    );
  } catch (error) {
    if (isSessionTranscriptProjectionUnavailableError(error)) {
      return [];
    }
    throw error;
  }
}

export function readRecentUserAssistantTextForSession(
  params: ReadRecentSessionConversationTextParams,
): Promise<SessionRecentConversationText[]> {
  return readRecentUserAssistantTurnsForSession(params, false);
}

export async function readRecentUserAssistantTurnsForSession(
  params: ReadRecentSessionConversationTextParams &
    Pick<ReadRecentSessionConversationTurnOptions, "candidateMessageIds">,
  includeTurnIdentity = true,
): Promise<SessionRecentConversationTurn[]> {
  return withSessionTranscriptReadScope(params, [], (scope, assertCurrent) =>
    readRecentUserAssistantTextFromSqliteTranscript(scope, assertCurrent, {
      ...params,
      includeTurnIdentity,
    }),
  );
}

export async function hasSessionTranscriptContextText(params: {
  agentId: string;
  sessionKey: string;
  storePath?: string;
  contextText: string;
  matchesAssistantText: (text: string) => boolean;
}): Promise<boolean> {
  const selection = {
    contextText: params.contextText,
    matchesAssistantText: params.matchesAssistantText,
  };
  return withSessionTranscriptReadScope(params, false, async (scope) => {
    const { readSessionTranscriptModelContextAsync } =
      await import("./session-transcript-context-read.js");
    let contextReadCompleted = false;
    try {
      return await readSessionTranscriptModelContextAsync(
        scope,
        ({ events }) => {
          contextReadCompleted = true;
          return hasSessionContextText(
            Array.from(iterateSessionContextMessages(events.filter(isIndexedSessionEntry))),
            selection,
          );
        },
        resolveSessionTranscriptReadFence(scope),
        undefined,
        undefined,
        {
          maxBytes: MAX_VISIBLE_MESSAGE_MAX_BYTES,
          maxEvents: MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
        },
        true,
      );
    } catch (error) {
      if (
        (!contextReadCompleted && error instanceof RangeError) ||
        isSessionTranscriptProjectionUnavailableError(error)
      ) {
        return false;
      }
      throw error;
    }
  });
}

async function withSessionTranscriptReadScope<T>(
  params: { agentId: string; sessionKey: string; storePath?: string },
  missing: T,
  consume: (
    scope: SessionTranscriptRuntimeTarget & { env?: NodeJS.ProcessEnv },
    assertCurrent: () => void,
  ) => Promise<T>,
): Promise<T> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return missing;
  }
  const explicitAgentId = params.agentId?.trim() ? normalizeAgentId(params.agentId) : undefined;
  const sessionKeyAgentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (
    explicitAgentId &&
    sessionKeyAgentId &&
    explicitAgentId !== normalizeAgentId(sessionKeyAgentId)
  ) {
    throw new SessionTranscriptAgentScopeMismatchError(explicitAgentId, sessionKeyAgentId);
  }
  const agentId = explicitAgentId ?? resolveAgentIdFromSessionKey(sessionKey);
  const scopedSessionKey = scopeLegacySessionKeyToAgent({ agentId, sessionKey }) ?? sessionKey;
  const storePath = params.storePath ?? resolveDefaultSessionStorePath(agentId);
  return withSessionEntryReadOnlyInWorker(
    { agentId, sessionKey: scopedSessionKey, storePath },
    () => {},
    async (read, owner) => {
      if (!read.ok) {
        throw read.error;
      }
      if (!read.value?.sessionId) {
        return missing;
      }
      const result = await consume(
        {
          agentId,
          sessionKey: scopedSessionKey,
          sessionId: read.value.sessionId,
          storePath: owner.source?.path ?? owner.scope?.storePath ?? storePath,
          env: owner.scope?.env,
        },
        owner.assertCurrent,
      );
      owner.assertCurrent();
      return result;
    },
  );
}

export async function readLatestAssistantTextFromSessionTranscript(
  target:
    | string
    | {
        agentId?: string;
        sessionId: string;
        sessionKey?: string;
        storePath?: string;
      }
    | undefined,
): Promise<LatestAssistantTranscriptText | undefined> {
  const sqliteScope =
    target && typeof target === "object" ? target : parseSqliteSessionFileMarker(target);
  if (sqliteScope) {
    return readLatestTranscriptAssistantTextAsync(sqliteScope);
  }
  const sessionFile = typeof target === "string" ? target : undefined;
  if (!sessionFile?.trim()) {
    return undefined;
  }

  for await (const line of streamSessionTranscriptLinesReverse(sessionFile)) {
    try {
      const assistantText = parseAssistantTranscriptText(line);
      if (assistantText) {
        return assistantText;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

type SessionTranscriptAssistantAppendOptions = {
  agentId?: string;
  sessionKey: string;
  expectedSessionId?: string;
  expectedLifecycleRevision?: SessionLifecycleRevisionExpectation;
  expectedWriterRunId?: string;
  expectedSessionState?: SessionTranscriptTurnExpectedState;
  sessionLifecyclePatch?: SessionTranscriptTurnLifecyclePatch;
  eventId?: string;
  idempotencyKey?: string;
  runId?: string;
  storePath?: string;
  updateMode?: SessionTranscriptUpdateMode;
  config?: OpenClawConfig;
  beforeMessageWrite?: AssistantBeforeMessageWrite;
  assertCurrent?: () => void;
  onMessageCommitted?: SessionTranscriptTurnPersistOptions["onMessageCommitted"];
  prepareDisplayContent?: () => Promise<Array<Record<string, unknown>> | undefined>;
  contextFreeCommand?: true;
  command?: { text: string; idempotencyKey: string };
};

export async function appendAssistantMessageToSessionTranscript(
  params: SessionTranscriptAssistantAppendOptions & {
    text?: string;
    mediaUrls?: string[];
    content?: SessionTranscriptAssistantMessage["content"];
    displayContent?: Array<Record<string, unknown>>;
    deliveryMirror?: InternalSessionTranscriptDeliveryMirror;
  },
): Promise<SessionTranscriptAppendResult> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return { ok: false, reason: "missing sessionKey" };
  }

  const mirrorText = params.content
    ? null
    : resolveMirroredTranscriptText({
        text: params.text,
        mediaUrls: params.mediaUrls,
      });
  const content =
    params.content ?? (mirrorText ? [{ type: "text" as const, text: mirrorText }] : []);
  const displayContent = params.displayContent?.map((block) => Object.assign({}, block));
  if (content.length === 0 && !displayContent?.length) {
    return { ok: false, reason: "empty text" };
  }

  return appendExactAssistantMessageToSessionTranscript({
    ...params,
    sessionKey,
    expectedWriterRunId: params.expectedWriterRunId || undefined,
    message: {
      ...recordAssistantManagedMediaUrls(
        { role: "assistant" as const, openclawDelivery: { mediaUrls: [] } },
        params.mediaUrls,
      ),
      content,
      ...(displayContent ? { [ASSISTANT_DISPLAY_CONTENT_FIELD]: displayContent } : {}),
      api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
      provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
      model: params.command ? "command" : OPENCLAW_DELIVERY_MIRROR_MODEL,
      usage: makeZeroUsageSnapshot(),
      stopReason: "stop" as const,
      timestamp: Date.now(),
      ...(!params.command && params.deliveryMirror
        ? { openclawDeliveryMirror: params.deliveryMirror }
        : {}),
    },
  });
}

export async function appendExactAssistantMessageToSessionTranscript(
  params: SessionTranscriptAssistantAppendOptions & {
    message: SessionTranscriptAssistantMessage;
  },
): Promise<SessionTranscriptAppendResult> {
  const assertCurrent = () => params.assertCurrent?.();
  const authority = { assertCurrent, authorize: assertCurrent };
  if (captureSessionActorStorageOwner(params, authority)) {
    return (
      (await withSessionActorStorage(
        params,
        {
          authority,
          lifetime: { assertCurrent, assertReadable: assertCurrent },
          create: Boolean(params.command),
        },
        () => appendExactAssistantMessageWithSource(params),
      )) ?? {
        ok: false,
        ...(params.expectedSessionId ? { code: "session-rebound" as const } : {}),
        reason: `unknown sessionKey: ${params.sessionKey}`,
      }
    );
  }
  return appendExactAssistantMessageWithSource(params);
}

async function appendExactAssistantMessageWithSource(
  params: Parameters<typeof appendExactAssistantMessageToSessionTranscript>[0],
): Promise<SessionTranscriptAppendResult> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return { ok: false, reason: "missing sessionKey" };
  }
  if (params.message.role !== "assistant") {
    return { ok: false, reason: "message role must be assistant" };
  }

  const explicitAgentId = params.agentId?.trim() || undefined;
  const sessionAgentId = parseAgentSessionKey(sessionKey)?.agentId;
  const transcriptAgentId = explicitAgentId ?? sessionAgentId;
  const configuredDefaultAgentId =
    !transcriptAgentId && params.config ? resolveDefaultAgentId(params.config) : undefined;
  const storeAgentId =
    transcriptAgentId ?? resolveAgentIdFromSessionKey(sessionKey, configuredDefaultAgentId);
  const memory = getSessionActorStorageBinding(params);
  const storePath =
    memory?.path ??
    params.storePath ??
    resolveSessionStorePathCore(params.config?.session?.store, { agentId: storeAgentId });
  const resolved = memory
    ? {
        existing: memory.actor.storage.readCurrent(
          {
            type: "session.entry.read",
            input: { sessionKey: resolveSqliteSessionKey(sessionKey, memory.agentId) },
          },
          memory.authority,
        ),
        normalizedKey: resolveSqliteSessionKey(sessionKey, memory.agentId),
      }
    : await withSessionEntryReadOnlyInWorker(
        { ...(transcriptAgentId ? { agentId: transcriptAgentId } : {}), sessionKey, storePath },
        () => params.assertCurrent?.(),
        async (read, owner) => {
          if (!read.ok) {
            throw read.error;
          }
          return {
            existing: read.value,
            normalizedKey: resolveSqliteSessionKey(
              sessionKey,
              owner.scope?.agentId ?? storeAgentId,
            ),
          };
        },
      );
  const { normalizedKey } = resolved;
  let entry = resolved.existing;
  if (
    (params.expectedSessionId && entry?.sessionId !== params.expectedSessionId) ||
    (params.expectedLifecycleRevision !== undefined &&
      entry?.lifecycleRevision !== (params.expectedLifecycleRevision ?? undefined)) ||
    (params.expectedWriterRunId !== undefined &&
      entry?.activeWriterRunId !== params.expectedWriterRunId)
  ) {
    return {
      ok: false,
      code: "session-rebound",
      reason: entry
        ? `session rebound for sessionKey: ${sessionKey}`
        : `session-entry-missing for sessionKey: ${sessionKey}`,
    };
  }
  if (!entry && params.command) {
    const created = await createSessionEntryWithTranscript(
      { agentId: storeAgentId, sessionKey: resolved.normalizedKey, storePath },
      ({ existingEntry }) => ({
        ok: true,
        entry: existingEntry ?? { sessionId: randomUUID(), updatedAt: Date.now() },
      }),
      { commitGuard: params.assertCurrent },
    );
    if (!created.ok) {
      return { ok: false, reason: created.error };
    }
    entry = created.entry;
  }
  if (!entry?.sessionId) {
    return { ok: false, reason: `unknown sessionKey: ${sessionKey}` };
  }

  const explicitIdempotencyKey =
    params.idempotencyKey ??
    ((params.message as { idempotencyKey?: unknown }).idempotencyKey as string | undefined);
  const message = {
    ...params.message,
    ...(params.contextFreeCommand
      ? {
          excludeFromContext: true,
          __openclaw: {
            ...asOptionalRecord(
              "__openclaw" in params.message ? params.message["__openclaw"] : undefined,
            ),
            contextFreeCommand: true,
          },
        }
      : {}),
    ...(explicitIdempotencyKey ? { idempotencyKey: explicitIdempotencyKey } : {}),
  } as Parameters<SessionManager["appendMessage"]>[0];
  const preparedUnkeyedMessage =
    !explicitIdempotencyKey && params.beforeMessageWrite
      ? applyBeforeMessageWriteToAssistant({
          message,
          beforeMessageWrite: params.beforeMessageWrite,
          agentId: transcriptAgentId,
          sessionKey: normalizedKey,
        })
      : message;
  if (!preparedUnkeyedMessage) {
    return {
      ok: false,
      code: "blocked",
      reason: "blocked by before_message_write",
    };
  }
  const target: SessionTranscriptAppendTarget = {
    ...(transcriptAgentId ? { agentId: transcriptAgentId } : {}),
    sessionId: entry.sessionId,
    sessionKey: normalizedKey,
    storePath,
  };
  if (
    isRedundantDeliveryMirror(params.message) &&
    !explicitIdempotencyKey &&
    !params.prepareDisplayContent
  ) {
    await waitForSessionTranscriptProjection(target);
  }
  let equivalentAssistant: { messageId: string; assertCurrent: () => void } | undefined;
  const turn = await persistSessionTranscriptTurn(target, {
    assertCurrent: params.assertCurrent,
    cwd: entry.spawnedCwd,
    ...(params.expectedSessionId ? { expectedSessionId: params.expectedSessionId } : {}),
    ...(params.expectedLifecycleRevision !== undefined
      ? { expectedLifecycleRevision: params.expectedLifecycleRevision }
      : {}),
    ...(params.expectedWriterRunId !== undefined
      ? { expectedWriterRunId: params.expectedWriterRunId }
      : {}),
    ...(params.expectedSessionState ? { expectedSessionState: params.expectedSessionState } : {}),
    ...(params.sessionLifecyclePatch
      ? { sessionLifecyclePatch: params.sessionLifecyclePatch }
      : {}),
    ...(params.config ? { config: params.config } : {}),
    ...(params.runId ? { runId: params.runId } : {}),
    updateMode: params.updateMode ?? "inline",
    onMessageCommitted: params.onMessageCommitted,
    publishWhen: params.prepareDisplayContent ? "always" : undefined,
    touchSessionEntry: true,
    messages: [
      ...(params.command
        ? [
            {
              message: {
                role: "user" as const,
                content: [{ type: "text" as const, text: params.command.text }],
                timestamp: Date.now(),
                idempotencyKey: params.command.idempotencyKey,
                ...(params.contextFreeCommand
                  ? { excludeFromContext: true, __openclaw: { contextFreeCommand: true } }
                  : {}),
              },
              idempotencyLookup: "scan" as const,
            },
          ]
        : []),
      {
        message: preparedUnkeyedMessage,
        ...(params.eventId ? { eventId: params.eventId } : {}),
        ...(explicitIdempotencyKey ? { idempotencyLookup: "scan" } : {}),
        ...(explicitIdempotencyKey && params.beforeMessageWrite
          ? {
              workerPreparation: {
                prepareMessageAfterIdempotencyCheck: (candidate: unknown) =>
                  applyBeforeMessageWriteToAssistant({
                    message: candidate as Parameters<SessionManager["appendMessage"]>[0],
                    beforeMessageWrite: params.beforeMessageWrite,
                    explicitIdempotencyKey,
                    agentId: transcriptAgentId,
                    sessionKey: normalizedKey,
                  }),
              },
            }
          : {}),
        shouldAppend: async (appendTarget) => {
          const messageId =
            isRedundantDeliveryMirror(params.message) &&
            !explicitIdempotencyKey &&
            !params.prepareDisplayContent
              ? await findLatestEquivalentAssistantMessageId(
                  appendTarget,
                  preparedUnkeyedMessage as SessionTranscriptAssistantMessage,
                )
              : undefined;
          equivalentAssistant = messageId
            ? { messageId, assertCurrent: captureOwnedTranscriptWriteAssertion(appendTarget) }
            : undefined;
          if (!equivalentAssistant && params.prepareDisplayContent) {
            const prior = explicitIdempotencyKey
              ? await findTranscriptEvent(
                  { ...appendTarget, sessionId: target.sessionId },
                  { kind: "idempotency", key: explicitIdempotencyKey },
                )
              : undefined;
            const displayContent = prior
              ? asOptionalRecord(readTranscriptEventMessage(prior.event))?.[
                  ASSISTANT_DISPLAY_CONTENT_FIELD
                ]
              : await params.prepareDisplayContent();
            if (displayContent) {
              Object.assign(preparedUnkeyedMessage, {
                [ASSISTANT_DISPLAY_CONTENT_FIELD]: displayContent,
              });
            }
          }
          return !equivalentAssistant;
        },
      },
    ],
  });
  if (turn.rejectedReason === "session-rebound") {
    return {
      ok: false,
      code: "session-rebound",
      reason: `session rebound for sessionKey: ${sessionKey}`,
    };
  }
  if (equivalentAssistant) {
    const anchor = await readActiveTranscriptEntryAnchorAsync({
      ...target,
      entryId: equivalentAssistant.messageId,
    });
    equivalentAssistant.assertCurrent();
    params.assertCurrent?.();
    return {
      ok: true,
      target,
      messageId: equivalentAssistant.messageId,
      ...(anchor ? { anchor } : {}),
    };
  }
  const appendedResult = turn.messages.find(
    ({ message: persistedMessage }) =>
      typeof persistedMessage === "object" &&
      persistedMessage !== null &&
      "role" in persistedMessage &&
      persistedMessage.role === "assistant",
  );
  if (!appendedResult) {
    return {
      ok: false,
      code: "blocked",
      reason: "blocked by before_message_write",
    };
  }
  const { anchor, messageId } = appendedResult;
  if (!params.expectedSessionId) {
    try {
      const now = Date.now();
      await updateSessionEntry(
        { agentId: transcriptAgentId, sessionKey: normalizedKey, storePath },
        (current) =>
          current.sessionId !== entry.sessionId
            ? null
            : {
                updatedAt: Math.max(current.updatedAt ?? 0, now),
                sessionStartedAt: current.sessionStartedAt ?? entry.sessionStartedAt ?? now,
              },
      );
    } catch (err) {
      rethrowIncognitoSessionError(err);
      return {
        ok: false,
        reason: formatErrorMessage(err),
      };
    }
  }
  return { ok: true, target, messageId, ...(anchor ? { anchor } : {}) };
}

function isRedundantDeliveryMirror(message: SessionTranscriptAssistantMessage): boolean {
  return (
    message.provider === OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER &&
    message.model === OPENCLAW_DELIVERY_MIRROR_MODEL
  );
}

async function readLatestVisibleTranscriptMessage(scope: {
  agentId: string;
  sessionId: string;
  sessionKey: string;
  storePath: string;
}): Promise<{ id?: string; message: unknown } | undefined> {
  try {
    const event = (await prepareSessionTranscriptHydration(scope).readLatestActiveMessage())?.event;
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      return undefined;
    }
    const record = event as { id?: unknown; message?: unknown };
    if (record.message === undefined) {
      return undefined;
    }
    return {
      ...(typeof record.id === "string" ? { id: record.id } : {}),
      message: record.message,
    };
  } catch (error) {
    rethrowIncognitoSessionError(error);
    return undefined;
  }
}

async function findLatestEquivalentAssistantMessageId(
  target: SessionTranscriptTurnWriteContext,
  message: SessionTranscriptAssistantMessage,
): Promise<string | undefined> {
  const expected = projectAssistantTranscriptMirrorIdentity(sanitizeTranscriptMessage(message));
  if (!expected) {
    return undefined;
  }

  if (target.storePath && target.sessionId && target.agentId && target.sessionKey) {
    const latest = await readLatestVisibleTranscriptMessage({
      agentId: target.agentId,
      sessionId: target.sessionId,
      sessionKey: target.sessionKey,
      storePath: target.storePath,
    });
    const candidate = latest
      ? projectAssistantTranscriptMirrorIdentity(
          sanitizeTranscriptMessage(latest.message as AgentMessage),
        )
      : undefined;
    return isDeepStrictEqual(candidate, expected) ? latest?.id : undefined;
  }

  return undefined;
}
