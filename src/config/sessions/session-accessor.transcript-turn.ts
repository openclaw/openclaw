import { randomUUID } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { AgentSelectionRequiredError, listAgentIds } from "../../agents/agent-scope-config.js";
import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import {
  classifySessionKeyShape,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import {
  attachSessionTranscriptRunId,
  resolveTerminalAssistantTranscriptRunId,
} from "../../sessions/transcript-events.js";
import { IncognitoSessionMissingError } from "../../state/incognito-session-error.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfigSnapshot } from "../io.js";
import { tryResolveLegacyCompatibilityAgentId } from "../legacy.default-agent-owner.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { resolveSessionStorePathCore } from "./paths.js";
import { updateSessionEntry } from "./session-accessor.entry-mutation.js";
import { resolveSessionEntryFromStore } from "./session-accessor.entry.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import {
  readCommittedTranscriptMessageSequence,
  rememberCommittedTranscriptMessageSequences,
} from "./session-accessor.sqlite-transcript-sequences.js";
import { sanitizeTranscriptMessageForStorage } from "./session-accessor.sqlite-transcript-store.js";
import { appendExpectedSessionTranscriptTurn } from "./session-accessor.sqlite-transcript-turn.js";
import { resolveSessionTranscriptRuntimeTarget } from "./session-accessor.transcript-target.js";
import { appendTranscriptMessage, emitTranscriptUpdate } from "./session-accessor.transcript.js";
import type {
  SessionTranscriptWriteScope,
  TranscriptMessageAppendResult,
  SessionTranscriptTurnUpdateMode,
  SessionTranscriptTurnMessageAppend,
  SessionTranscriptTurnWriteContext,
  SessionTranscriptTurnPersistOptions,
  SessionTranscriptTurnPersistResult,
} from "./session-accessor.types.js";
import { withSessionActorStorage } from "./session-actor-storage-acquisition.js";
import {
  captureSessionActorStorageOwner,
  getSessionActorStorageBinding,
} from "./session-actor-storage-binding.js";
import { readRetainedSessionEntryFacts } from "./session-entry-read-facts.js";
import { getSessionInputActor } from "./session-input-actor.js";
import { composeSessionSourceAssertion } from "./session-source-authority.js";
import { resolvePersistedSessionStoreOwnerForTarget } from "./session-store-owner.js";
import { completeSessionTranscriptCommit } from "./session-transcript-commit-completion.js";
import { runExclusiveSessionStoreWrite } from "./store-writer.js";
import { captureSessionTranscriptTargetBinding } from "./transcript-target-binding.js";
import {
  captureSessionTranscriptSourcePublication,
  captureOwnedTranscriptWriteAssertion,
  getOwnedSessionTranscriptWriterFence,
  runWithOwnedSessionTranscriptWrite,
} from "./transcript-write-context.js";
import type { SessionEntry } from "./types.js";

function resolveTranscriptTurnAgentId(params: {
  config: OpenClawConfig;
  scopeAgentId?: string;
  sessionKey: string;
  storePath?: string;
  sessionStore?: Record<string, SessionEntry>;
  env?: NodeJS.ProcessEnv;
}): string {
  const keyShape = classifySessionKeyShape(params.sessionKey);
  if (keyShape === "malformed_agent") {
    throw new Error("Malformed agent session key; refusing transcript turn persistence.");
  }
  const scopedAgentId = params.scopeAgentId?.trim()
    ? normalizeAgentId(params.scopeAgentId)
    : undefined;
  const parsedAgentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  const keyAgentId = parsedAgentId ? normalizeAgentId(parsedAgentId) : undefined;
  if (scopedAgentId && keyAgentId && scopedAgentId !== keyAgentId) {
    throw new Error(
      `Session key owner "${keyAgentId}" does not match requested agent "${scopedAgentId}".`,
    );
  }
  const persistedStoreOwner =
    params.sessionStore && !params.storePath
      ? ({ kind: "none" } as const)
      : resolvePersistedSessionStoreOwnerForTarget({
          config: params.config,
          sessionKey: params.sessionKey,
          storePath: params.storePath,
          env: params.env,
        });
  if (
    scopedAgentId &&
    persistedStoreOwner.kind === "configured" &&
    scopedAgentId !== persistedStoreOwner.agentId
  ) {
    throw new AgentSelectionRequiredError(listAgentIds(params.config), {
      surface: "transcript turn persistence",
      hint: `The shared fixed-store row belongs to agent "${persistedStoreOwner.agentId}", not agent "${scopedAgentId}".`,
    });
  }
  if (persistedStoreOwner.kind === "retired") {
    throw new AgentSelectionRequiredError(listAgentIds(params.config), {
      surface: "transcript turn persistence",
      hint: `The shared fixed-store row belongs to retired agent "${persistedStoreOwner.agentId}".`,
    });
  }
  const agentId =
    keyAgentId ??
    (persistedStoreOwner.kind === "configured" ? persistedStoreOwner.agentId : undefined) ??
    scopedAgentId ??
    tryResolveLegacyCompatibilityAgentId(params.config);
  if (agentId) {
    return normalizeAgentId(agentId);
  }
  throw new AgentSelectionRequiredError(listAgentIds(params.config), {
    surface: "transcript turn persistence",
    hint: "Pass an agentId or use an agent-qualified session key.",
  });
}

export async function appendTranscriptMessages<TMessage>(
  scope: SessionTranscriptWriteScope,
  options: Pick<SessionTranscriptTurnPersistOptions, "config" | "cwd"> & {
    messages: readonly Omit<
      SessionTranscriptTurnMessageAppend,
      | "config"
      | "cwd"
      | "parentId"
      | "preparation"
      | "prepareMessageAfterIdempotencyCheck"
      | "shouldAppend"
    >[];
  },
): Promise<TranscriptMessageAppendResult<TMessage>[]> {
  if (options.messages.length === 0) {
    return [];
  }
  const expectedSessionId = scope.sessionId?.trim();
  if (!expectedSessionId) {
    throw new Error("Cannot append a transcript batch without an exact session id");
  }
  const turn = await persistExpectedSessionTranscriptTurn(scope, {
    atomicGroup: true,
    config: options.config,
    cwd: options.cwd,
    expectedSessionId,
    messages: options.messages.map((append) => ({
      ...append,
      eventId: append.eventId ?? randomUUID(),
      message: sanitizeTranscriptMessageForStorage(append.message),
      now: append.now ?? Date.now(),
    })),
    updateMode: "none",
  });
  if (turn.rejectedReason) {
    throw new Error("Transcript session changed before batch append");
  }
  return turn.messages as TranscriptMessageAppendResult<TMessage>[];
}

export async function persistSessionTranscriptTurn(
  scope: SessionTranscriptWriteScope & {
    sessionEntry?: SessionEntry;
    sessionStore?: Record<string, SessionEntry>;
  },
  options: SessionTranscriptTurnPersistOptions,
): Promise<SessionTranscriptTurnPersistResult> {
  const memory = captureSessionActorStorageOwner(scope, {
    assertCurrent: () => options.assertCurrent?.(),
    authorize: () => options.assertCurrent?.(),
  });
  const expectedSessionId = options.expectedSessionId ?? (memory ? scope.sessionId : undefined);
  if (expectedSessionId) {
    return await persistExpectedSessionTranscriptTurn(scope, { ...options, expectedSessionId });
  }
  if (
    options.messages.some(
      (append) => append.workerPreparation?.prepareMessageAfterIdempotencyCheckAsync,
    )
  ) {
    throw new Error("Awaited transcript preparation requires an expected session id");
  }
  if (options.sessionLifecyclePatch || options.initialSessionEntry) {
    throw new Error("Cannot mutate a session turn without an expected session id");
  }
  const fixedMessages =
    options.messages.length > 0 &&
    options.messages.every(
      (append) =>
        !append.shouldAppend &&
        !append.shouldAppendInTransaction &&
        !append.workerPreparation &&
        !append.preparation &&
        !append.prepareMessageAfterIdempotencyCheck &&
        !append.beforeFreshMessageCommit,
    );
  const prepareTarget = () =>
    prepareTranscriptTurnTarget(scope, options.config, {
      deferRuntimeTarget: fixedMessages,
      reuseResidentEntry: fixedMessages,
    });
  const target =
    fixedMessages && scope.storePath && scope.sessionKey && getDatabaseEngineInput("agent")
      ? await runExclusiveSessionStoreWrite(scope.storePath, prepareTarget, {
          identities: [scope.sessionKey],
          reentrant: true,
        })
      : await prepareTarget();
  const resolved = scope.sessionStore
    ? resolveSessionEntryFromStore({ store: scope.sessionStore, sessionKey: target.sessionKey })
    : undefined;
  const previousSessionEntry = resolved?.existing ?? scope.sessionEntry;
  if (
    (target.resolveRuntimeTarget || target.selectedSessionId != null) &&
    target.storePath &&
    target.sessionKey &&
    target.sessionId
  ) {
    return await persistExpectedSessionTranscriptTurn(
      {
        ...scope,
        ...target,
      },
      {
        ...options,
        expectedSessionId: target.sessionId,
      },
      target,
    );
  }
  const appendedMessages = await runWithOwnedSessionTranscriptWrite(
    {
      sessionFile: target.sessionKey,
      sessionKey: target.sessionKey,
      sessionTarget: target,
    },
    () => appendTranscriptTurnMessages(target, options),
  );
  let sessionEntry = previousSessionEntry;
  if (
    options.touchSessionEntry === true &&
    appendedMessages.some((message) => message.appended) &&
    target.storePath &&
    target.sessionKey &&
    target.sessionId
  ) {
    const updatedAt = Date.now();
    const updated = await updateSessionEntry(
      {
        sessionKey: target.sessionKey,
        storePath: target.storePath,
        ...(target.agentId ? { agentId: target.agentId } : {}),
        ...(target.env ? { env: target.env } : {}),
      },
      (current) =>
        current.sessionId === target.sessionId
          ? { updatedAt: Math.max(current.updatedAt ?? 0, updatedAt) }
          : null,
      { skipMaintenance: true },
    );
    if (updated && scope.sessionStore) {
      scope.sessionStore[target.sessionKey] = updated;
    }
    sessionEntry = updated ?? previousSessionEntry;
  }
  await publishTranscriptTurnUpdate({
    target,
    sessionEntry,
    updateMode: options.updateMode ?? "inline",
    publishWhen: options.publishWhen ?? "when-appended",
    appendedMessages,
    runId: options.runId,
    assistantItemIds: options.assistantItemIds,
  });

  return {
    messages: appendedMessages,
    sessionEntry,
  };
}

async function appendTranscriptTurnMessages(
  target: SessionTranscriptWriteScope,
  options: SessionTranscriptTurnPersistOptions,
): Promise<TranscriptMessageAppendResult<unknown>[]> {
  const selectedMessages: SessionTranscriptTurnMessageAppend[] = [];
  for (const append of options.messages) {
    if (
      !append.shouldAppend ||
      (await append.shouldAppend({
        ...(target.agentId ? { agentId: target.agentId } : {}),
        ...(target.sessionId ? { sessionId: target.sessionId } : {}),
        ...(target.sessionKey ? { sessionKey: target.sessionKey } : {}),
        ...(target.storePath ? { storePath: target.storePath } : {}),
      }))
    ) {
      selectedMessages.push(append);
    }
  }
  const appendedMessages: TranscriptMessageAppendResult<unknown>[] = [];
  for (const append of selectedMessages) {
    const { shouldAppend: _shouldAppend, workerPreparation, ...appendOptions } = append;
    const {
      prepareMessageAfterIdempotencyCheck: prepare,
      beforeFreshMessageCommit,
      ...preparedOptions
    } = workerPreparation ?? {};
    const source =
      beforeFreshMessageCommit && composeSessionSourceAssertion([beforeFreshMessageCommit]);
    const result = await appendTranscriptMessage(
      {
        ...(target.agentId ? { agentId: target.agentId } : {}),
        ...(target.env ? { env: target.env } : {}),
        ...(target.sessionId ? { sessionId: target.sessionId } : {}),
        ...(target.sessionKey ? { sessionKey: target.sessionKey } : {}),
        ...(target.storePath ? { storePath: target.storePath } : {}),
      },
      {
        ...appendOptions,
        ...preparedOptions,
        ...(prepare || source
          ? {
              preparation: {
                prepareMessage: prepare && (async (message: unknown) => prepare(message)),
                source,
              },
            }
          : {}),
        message: attachSessionTranscriptRunId(appendOptions.message, options.runId),
        ...((append.cwd ?? options.cwd) ? { cwd: append.cwd ?? options.cwd } : {}),
        ...((append.config ?? options.config) ? { config: append.config ?? options.config } : {}),
      },
    );
    if (result) {
      const completion = completeSessionTranscriptCommit([result], options.onMessageCommitted);
      if (completion) {
        await completion;
      }
      appendedMessages.push(result);
    }
  }
  await rememberCommittedTranscriptMessageSequences(target, appendedMessages);
  return appendedMessages;
}

async function persistExpectedSessionTranscriptTurn(
  scope: SessionTranscriptWriteScope & {
    sessionEntry?: SessionEntry;
    sessionStore?: Record<string, SessionEntry>;
  },
  options: SessionTranscriptTurnPersistOptions & {
    expectedSessionId: string;
  },
  preparedTarget?: Awaited<ReturnType<typeof prepareTranscriptTurnTarget>>,
): Promise<SessionTranscriptTurnPersistResult> {
  const requestedSessionKey = scope.sessionKey?.trim();
  const expectedSessionId = options.expectedSessionId;
  const selectedScope = { ...scope, sessionId: expectedSessionId };
  if (!getSessionActorStorageBinding(selectedScope)) {
    const assertOwned = captureOwnedTranscriptWriteAssertion(selectedScope);
    const assertCurrent = () => {
      assertOwned();
      options.assertCurrent?.();
    };
    const authority = { assertCurrent, authorize: assertCurrent };
    if (captureSessionActorStorageOwner(selectedScope, authority)) {
      const result = await withSessionActorStorage(
        selectedScope,
        {
          authority,
          lifetime: { assertCurrent, assertReadable: assertCurrent },
          create: Boolean(options.initialSessionEntry),
        },
        () => persistExpectedSessionTranscriptTurn(scope, options, preparedTarget),
      );
      if (!result) {
        throw new IncognitoSessionMissingError();
      }
      return result;
    }
  }
  using phase = observeDiagnosticsTimelinePhases("persist.transcript.target");
  const onCommittedSource = captureSessionTranscriptSourcePublication({
    ...scope,
    sessionId: expectedSessionId,
  });
  const { selectedSessionId, selectedLifecycleRevision, resolveRuntimeTarget, ...prepared } =
    preparedTarget ??
    (await prepareTranscriptTurnTarget({ ...scope, sessionId: expectedSessionId }, options.config, {
      deferRuntimeTarget:
        !options.groupCommit && !options.messages.some((append) => append.shouldAppend),
    }));
  let target = prepared;
  const ownerScope = { ...target, sessionKey: requestedSessionKey ?? target.sessionKey };
  const inheritedWriterFence = getOwnedSessionTranscriptWriterFence({
    sessionFile: target.sessionKey,
    sessionKey: ownerScope.sessionKey,
    sessionTarget: ownerScope,
  });
  phase.mark("persist.transcript.commit");
  const turn = await runWithOwnedSessionTranscriptWrite(
    {
      sessionFile: target.sessionKey,
      sessionKey: ownerScope.sessionKey,
      sessionTarget: ownerScope,
    },
    () =>
      appendExpectedSessionTranscriptTurn(
        target,
        {
          config: options.config,
          cwd: options.cwd,
          keyFormat: "agent-qualified",
          selectedSessionId,
          selectedLifecycleRevision,
          expectedRequestedRow: options.expectedRequestedRow,
          resolveRuntimeTarget,
          expectedLifecycleRevision:
            options.expectedLifecycleRevision !== undefined
              ? options.expectedLifecycleRevision
              : inheritedWriterFence?.expectedLifecycleRevision,
          expectedWriterRunId:
            options.expectedWriterRunId ?? inheritedWriterFence?.expectedWriterRunId,
          expectedSessionState: options.expectedSessionState,
          assertCurrent: options.assertCurrent,
          acceptedResultGuard: options.acceptedResultGuard,
          expectedSessionId,
          initialSessionEntry: options.initialSessionEntry,
          atomicGroup: options.atomicGroup,
          groupCommit: options.groupCommit,
          messages: options.messages.map((append) => ({
            ...append,
            message: attachSessionTranscriptRunId(append.message, options.runId),
          })),
          onMessageCommitted: options.onMessageCommitted,
          onCommittedSource,
          sessionLifecyclePatch: options.sessionLifecyclePatch,
          sessionFile: target.sessionKey!,
          touchSessionEntry: options.touchSessionEntry,
        },
        ownerScope,
      ),
  );

  if (turn.runtimeTarget) {
    target = { ...target, ...turn.runtimeTarget, storePath: target.storePath, env: target.env };
  }

  if (turn.rejectedReason === "session-rebound") {
    return {
      messages: [],
      rejectedReason: "session-rebound",
      sessionEntry: turn.sessionEntry,
    };
  }

  phase.mark("persist.transcript.publication");
  await publishTranscriptTurnUpdate({
    target:
      requestedSessionKey === target.sessionKey
        ? target
        : { ...target, sessionKey: requestedSessionKey },
    sessionEntry: turn.sessionEntry,
    updateMode: options.updateMode ?? "inline",
    publishWhen: options.publishWhen ?? "when-appended",
    appendedMessages: turn.appendedMessages,
    runId: options.runId,
    assistantItemIds: options.assistantItemIds,
  });

  if (turn.sessionEntry && scope.sessionStore) {
    scope.sessionStore[target.sessionKey] = turn.sessionEntry;
  }
  return {
    predicateSkipped: turn.predicateSkipped,
    messages: turn.appendedMessages,
    sessionEntry: turn.sessionEntry ?? scope.sessionEntry,
  };
}

async function prepareTranscriptTurnTarget(
  scope: SessionTranscriptWriteScope & {
    sessionStore?: Record<string, SessionEntry>;
  },
  config?: OpenClawConfig,
  preparation: { deferRuntimeTarget?: boolean; reuseResidentEntry?: boolean } = {},
) {
  const sessionKey = scope.sessionKey?.trim();
  if (!sessionKey || !scope.sessionId) {
    throw new Error("Cannot persist a transcript turn without a session key and session id");
  }
  const memory = getSessionActorStorageBinding(scope);
  if (memory) {
    const runtimeTarget = await resolveSessionTranscriptRuntimeTarget(
      {
        ...scope,
        agentId: memory.agentId,
        sessionKey: memory.actor.target.sessionKey,
        sessionId: scope.sessionId,
        storePath: memory.path,
      },
      config,
      { keyFormat: "agent-qualified" },
    );
    return {
      ...runtimeTarget,
      storePath: memory.path,
      env: scope.env,
      resolveRuntimeTarget: undefined,
    };
  }
  const effectiveConfig =
    config ?? getRuntimeConfigSnapshot() ?? (await captureRuntimeConfigAsyncReader()());
  const agentId = resolveTranscriptTurnAgentId({
    config: effectiveConfig,
    scopeAgentId: scope.agentId,
    sessionKey,
    storePath: scope.storePath,
    sessionStore: scope.sessionStore,
    env: scope.env,
  });
  const storePath =
    scope.storePath ??
    resolveSessionStorePathCore(effectiveConfig.session?.store, {
      agentId,
      env: scope.env,
    });
  const binding = captureSessionTranscriptTargetBinding({
    agentId,
    ...(scope.env ? { env: scope.env } : {}),
    sessionId: scope.sessionId,
    sessionKey,
    storePath,
  });
  if (preparation.deferRuntimeTarget) {
    const actor = await getSessionInputActor(binding, true);
    const database =
      !actor && preparation.reuseResidentEntry
        ? toDatabaseOptions(resolveSqliteTranscriptScope(binding))
        : undefined;
    const retained =
      database &&
      readRetainedSessionEntryFacts(
        {
          agentId: database.agentId,
          path: database.path ?? resolveOpenClawAgentSqlitePath(database),
        },
        { sessionKeys: [binding.sessionKey], projection: "full" },
      );
    if (actor || retained?.entries[0]?.entry.sessionId === binding.sessionId) {
      return {
        ...binding,
        selectedSessionId: undefined,
        selectedLifecycleRevision: undefined,
        resolveRuntimeTarget: true as const,
      };
    }
  }
  const runtimeTarget = await resolveSessionTranscriptRuntimeTarget(binding, effectiveConfig, {
    keyFormat: "agent-qualified",
  });
  return {
    ...runtimeTarget,
    storePath: binding.storePath,
    env: binding.env,
    resolveRuntimeTarget: undefined,
  };
}

async function publishTranscriptTurnUpdate(params: {
  target: SessionTranscriptTurnWriteContext;
  sessionEntry?: SessionEntry;
  updateMode: SessionTranscriptTurnUpdateMode;
  publishWhen: "always" | "when-appended";
  appendedMessages: TranscriptMessageAppendResult<unknown>[];
  runId?: string;
  assistantItemIds?: SessionTranscriptTurnPersistOptions["assistantItemIds"];
}): Promise<void> {
  if (params.updateMode === "none") {
    return;
  }
  const { assistantItemIds } = params;
  const readItemIds = (message: unknown) =>
    typeof assistantItemIds === "function"
      ? assistantItemIds(message)
      : isRecord(message) && message.role === "assistant"
        ? assistantItemIds
        : undefined;
  const appendedMessages = params.appendedMessages.filter(
    ({ appended, message }) =>
      appended || (typeof assistantItemIds === "function" && readItemIds(message) !== undefined),
  );
  if (params.publishWhen === "when-appended" && appendedMessages.length === 0) {
    return;
  }
  const target =
    params.target.agentId && params.target.sessionId && params.target.sessionKey
      ? {
          agentId: params.target.agentId,
          sessionId: params.target.sessionId,
          sessionKey: params.target.sessionKey,
          ...(params.target.storePath ? { storePath: params.target.storePath } : {}),
        }
      : undefined;
  const update = {
    ...(params.target.sessionKey ? { sessionKey: params.target.sessionKey } : {}),
    ...(params.target.agentId ? { agentId: params.target.agentId } : {}),
    ...(target ? { target } : {}),
    ...(params.sessionEntry?.lifecycleRevision
      ? { lifecycleRevision: params.sessionEntry.lifecycleRevision }
      : {}),
  };
  if (params.updateMode !== "inline" || appendedMessages.length === 0) {
    emitTranscriptUpdate(update);
    return;
  }
  const sequencedMessages = appendedMessages.map((message) => {
    const committedSeq = readCommittedTranscriptMessageSequence(message);
    const survived =
      appendedMessages.length === 1 || !message.appended || committedSeq !== undefined;
    return {
      message,
      messageSeq: survived ? (message.anchor?.displaySeq ?? committedSeq) : undefined,
    };
  });
  if (
    sequencedMessages.length > 1 &&
    sequencedMessages.some(({ messageSeq }) => messageSeq === undefined)
  ) {
    emitTranscriptUpdate(update);
    return;
  }
  for (const [index, { message, messageSeq }] of sequencedMessages.entries()) {
    if (index > 0) {
      await yieldToEventLoop();
    }
    const runId = resolveTerminalAssistantTranscriptRunId(message.message, params.runId);
    const itemIds = readItemIds(message.message);
    emitTranscriptUpdate({
      ...update,
      message: message.message,
      messageId: message.messageId,
      ...(messageSeq !== undefined ? { messageSeq } : {}),
      ...(message.anchor ? { anchor: message.anchor } : {}),
      ...(runId ? { runId } : {}),
      ...(itemIds?.length ? { assistantItemIds: itemIds } : {}),
    });
  }
}
