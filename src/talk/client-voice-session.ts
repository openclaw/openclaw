import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  appendTranscriptMessage,
  publishTranscriptUpdate,
} from "../config/sessions/session-accessor.js";
import { appendExpectedSessionTranscriptTurn } from "../config/sessions/session-accessor.sqlite-transcript-turn.js";
import type { SessionTranscriptReadScope } from "../config/sessions/session-accessor.types.js";
import { acquireSessionActorStorage } from "../config/sessions/session-actor-storage-acquisition.js";
import { runWithSessionActorStorage } from "../config/sessions/session-actor-storage-binding.js";
import { withSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../config/sessions/session-message-rewrite.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target-paths.js";
import { readActiveTranscriptEntryAnchorAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { prepareSessionTranscriptHydration } from "../config/sessions/session-transcript-hydration.js";
import { readAssistantConsultReply } from "../config/sessions/transcript-consult-reply.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  onTrustedInternalDiagnosticEvent,
  onTrustedToolExecutionEvent,
  type TrustedToolExecutionEvent,
} from "../infra/diagnostic-events.js";
import { createSqliteLifecycleAggregateError } from "../infra/sqlite-lifecycle-errors.js";
import type { DatabasePathIdentity } from "../infra/sqlite-worker-identity.js";
import { captureGatewayRootWorkReleaseObserver } from "../process/gateway-work-admission.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import {
  readAssistantSpokenResponseOrder,
  shouldUpdateSpokenResponse,
} from "../shared/assistant-display-content.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { runOpenClawAgentWriteAdmission } from "../state/openclaw-agent-write-admission.js";
import {
  CLIENT_VOICE_MUTATION_DIGEST_POLICY,
  ClientVoiceMutationDigestOwner,
  createClientVoiceMutationDigestDeliveryOptions,
} from "./client-voice-mutation-digest-owner.js";
import {
  captureClientVoiceSessionSettlement,
  withClientVoiceSessionSettlement,
  withClientVoiceSessionResources,
} from "./client-voice-session-lifecycle.js";
import { lookupClientVoiceSessions } from "./client-voice-session-read.js";
import {
  captureClientVoiceSessionSource,
  matchesClientVoiceRunSource,
  type ClientVoiceSessionSource,
  type ClientVoiceRun,
  captureClientVoiceSessionWriter,
  type ClientVoiceSessionWriter,
} from "./client-voice-session-source.js";
import {
  type ClientVoiceRunBinding,
  type ClientVoiceSessionRecord,
  operationKey,
  readVoiceSessionRecord as readRecord,
  VOICE_SESSION_STALE_AFTER_MS as STALE_AFTER_MS,
} from "./client-voice-session-store.js";
import {
  mutateAuthorizedClientVoiceSession,
  type ClientVoiceSessionMutationAuthority,
} from "./client-voice-session-write.js";
import type { VoiceSessionMutation } from "./client-voice-session-write.kernel.js";
import type { TalkConsultReadback } from "./talk-events.js";
import {
  buildPersistedVoiceMessage,
  VoiceTranscriptOperationRegistry,
  normalizeVoiceTranscriptText,
  voiceTranscriptEventId,
} from "./voice-transcript.js";

const voiceSessionByRunId = new Map<string, ClientVoiceRun>();
const voiceSessionOperations = new VoiceTranscriptOperationRegistry();
let unsubscribeToolEffects: (() => void) | undefined;
let unsubscribeRunCompletion: (() => void) | undefined;

async function closeVoiceSessionOperationOwner(
  params: Omit<Parameters<typeof closeClientVoiceSessionInternal>[0], "writer">,
  retainedWriter?: ClientVoiceSessionWriter,
): Promise<boolean> {
  return withClientVoiceSessionSettlement(
    async () => {
      const writer = retainedWriter ?? captureClientVoiceSessionWriter(params);
      const resources = retainedWriter ? [] : [writer];
      return withClientVoiceSessionResources(resources, async () => {
        let closed: boolean | undefined;
        await voiceSessionOperations.close(
          operationKey(params.agentId, params.voiceSessionId),
          async () => {
            closed = await closeClientVoiceSessionInternal({ ...params, writer });
          },
        );
        if (closed === undefined && params.staleBefore === undefined) {
          return await closeVoiceSessionOperationOwner(params, writer);
        }
        return closed ?? false;
      });
    },
    undefined,
    params.physicalSource?.settlementContext ?? retainedWriter?.settlementContext,
  );
}

async function recordClientVoiceToolEffect(event: TrustedToolExecutionEvent): Promise<void> {
  const owner = event.runId ? voiceSessionByRunId.get(event.runId) : undefined;
  if (!owner) {
    return;
  }
  const { binding, source } = owner;
  try {
    await runWithClientVoiceRunSettlement(owner, () =>
      withClientVoiceSessionSettlement(
        async () => {
          const writer = captureClientVoiceSessionWriter({ ...binding, physicalSource: source });
          await withClientVoiceSessionResources([writer], () =>
            writer.mutate({ ...binding, kind: "effect", event, now: Date.now() }),
          );
        },
        undefined,
        source.settlementContext,
      ),
    );
  } catch (error) {
    console.warn(`[talk] voice tool effect persistence failed: ${String(error)}`);
  }
}

function runWithClientVoiceRunSettlement<T>(owner: ClientVoiceRun, run: () => T): T {
  const capture = () => captureClientVoiceSessionSettlement(owner.source.settlementContext);
  const settlement = owner.settlement?.run(capture) ?? capture();
  try {
    return settlement.run(run);
  } finally {
    settlement.release();
  }
}

function retireClientVoiceRun(runId: string, owner: ClientVoiceRun, retry = true): void {
  if (voiceSessionByRunId.get(runId) !== owner) {
    return;
  }
  owner.retired = true;
  voiceSessionByRunId.delete(runId);
  owner.stopObserving?.();
  try {
    const { binding } = owner;
    if (retry) {
      const retryDigest = () => mutationDigestDeliveryOwner.retry(binding);
      if (owner.settlement) {
        owner.settlement.run(retryDigest);
      } else {
        retryDigest();
      }
    }
  } finally {
    owner.settlement?.release();
  }
}

function ensureToolEffectSubscription(): void {
  unsubscribeToolEffects ??= onTrustedToolExecutionEvent((event) => {
    void recordClientVoiceToolEffect(event);
  });
  unsubscribeRunCompletion ??= onTrustedInternalDiagnosticEvent(
    (event) => {
      if (event.type !== "run.completed") {
        return;
      }
      const owner = voiceSessionByRunId.get(event.runId);
      if (!owner || owner.settlement) {
        return;
      }
      retireClientVoiceRun(event.runId, owner);
    },
    { include: ["run.completed"] },
  );
}

export { createOrResumeClientVoiceSession } from "./client-voice-session-write.js";

export async function registerClientVoiceConsultRun(
  input: ClientVoiceSessionMutationAuthority & {
    agentId: string;
    sessionKey: string;
    voiceSessionId: string;
    runId: string;
    config?: OpenClawConfig;
    physicalSource?: ClientVoiceSessionSource;
    onRegistered?: (release: () => void) => void;
  },
): Promise<() => void> {
  const params = { ...input };
  const previous = voiceSessionByRunId.get(params.runId);
  const sameBinding =
    previous !== undefined && matchesClientVoiceRunSource(previous, params, params.physicalSource);
  const writer = sameBinding
    ? runWithClientVoiceRunSettlement(previous, () =>
        captureClientVoiceSessionWriter({
          ...params,
          physicalSource: params.physicalSource ?? previous.source,
        }),
      )
    : captureClientVoiceSessionWriter(params);
  const observeRelease = captureGatewayRootWorkReleaseObserver();
  const capture = () => captureClientVoiceSessionSettlement(writer.settlementContext);
  let settlement: ReturnType<typeof capture> | undefined;
  let registered: ClientVoiceRun | undefined;
  return withClientVoiceSessionResources(
    () => (settlement && settlement !== registered?.settlement ? [settlement, writer] : [writer]),
    async () => {
      try {
        settlement = (sameBinding ? previous.settlement?.run(capture) : undefined) ?? capture();
        const accepted = settlement;
        return await accepted.run(() => {
          const mutation: VoiceSessionMutation = {
            kind: "consult",
            agentId: params.agentId,
            sessionKey: params.sessionKey,
            voiceSessionId: params.voiceSessionId,
            runId: params.runId,
            now: Date.now(),
          };
          const publish = (record: ClientVoiceSessionRecord | undefined) => {
            const source = writer.source;
            const retired = sameBinding && previous.retired;
            let owner = retired ? undefined : voiceSessionByRunId.get(params.runId);
            if (!retired && !matchesClientVoiceRunSource(owner, params, source)) {
              if (owner) {
                retireClientVoiceRun(params.runId, owner);
              }
              owner = {
                binding: Object.freeze({
                  agentId: params.agentId,
                  voiceSessionId: params.voiceSessionId,
                  sessionKey: params.sessionKey,
                }),
                source,
                ...(observeRelease ? { settlement: accepted } : {}),
              };
              registered = owner;
              voiceSessionByRunId.set(params.runId, owner);
              const published = owner;
              owner.stopObserving = observeRelease?.((reason) =>
                retireClientVoiceRun(params.runId, published, reason === "settled"),
              );
            }
            if (record?.status === "closed" && params.config) {
              mutationDigestDeliveryOwner.record({
                agentId: params.agentId,
                voiceSessionId: params.voiceSessionId,
                context: {
                  config: params.config,
                  source: owner?.source ?? (sameBinding ? previous.source : source),
                },
              });
            }
            ensureToolEffectSubscription();
            const release = () => {
              if (owner) {
                retireClientVoiceRun(params.runId, owner);
              }
            };
            params.onRegistered?.(release);
            return release;
          };
          return params.requester || params.source
            ? mutateAuthorizedClientVoiceSession(params, writer, () => mutation, publish)
            : writer.mutate(mutation, publish);
        });
      } catch (error) {
        if (registered) {
          try {
            retireClientVoiceRun(params.runId, registered, false);
          } catch (releaseError) {
            throw createSqliteLifecycleAggregateError(
              [error, releaseError],
              "Voice session registration and cleanup failed",
              error,
            );
          }
        }
        throw error;
      }
    },
  );
}

export function resolveClientVoiceRunBinding(runId?: string): ClientVoiceRunBinding | undefined {
  return runId ? voiceSessionByRunId.get(runId)?.binding : undefined;
}

async function attachSpokenResponse(
  scope: SessionTranscriptReadScope & { sessionKey: string },
  params: {
    messageId: string;
    runId: string;
    text: string;
    spokenResponseOrder?: number;
    lifecycleRevision?: string;
    assertCurrent: SessionSourceAssertion;
  },
): Promise<boolean> {
  const anchor = await readActiveTranscriptEntryAnchorAsync({
    ...scope,
    entryId: params.messageId,
  });
  params.assertCurrent();
  if (!anchor) {
    return false;
  }
  let alreadySaved = false;
  const updated = await rewritePreparedTranscriptMessageAtAnchor(
    anchor,
    (value) => {
      const reply = readAssistantConsultReply(value, params.runId);
      if (!reply) {
        return undefined;
      }
      const { entry: message, metadata } = reply;
      const spoken = metadata?.spokenResponse;
      if (spoken !== undefined && typeof spoken !== "string") {
        return undefined;
      }
      const { spokenResponseOrder } = params;
      if (
        !shouldUpdateSpokenResponse(
          spoken,
          params.text,
          readAssistantSpokenResponseOrder(message),
          spokenResponseOrder,
        )
      ) {
        alreadySaved = true;
        return undefined;
      }
      return {
        ...message,
        __openclaw: {
          ...metadata,
          spokenResponse: params.text,
          ...(spokenResponseOrder ? { spokenResponseOrder } : {}),
        },
      };
    },
    {
      active: "sequence",
      expectedEntry: { lifecycleRevision: params.lifecycleRevision ?? null },
      assertCurrent: params.assertCurrent,
    },
  );
  if (updated) {
    await publishTranscriptUpdate(scope, {
      messageId: params.messageId,
      singleMessageRewrite: true,
    });
  }
  return Boolean(updated) || alreadySaved;
}

function appendVoiceTranscript(
  params: {
    agentId: string;
    sessionKey: string;
    sessionTarget: { sessionKey: string; storePath?: string };
    voiceSessionId: string;
    origin: "client" | "relay";
    entryId: string;
    role: "user" | "assistant";
    text: string;
    providerOwned?: boolean;
    timestamp?: number;
    config?: OpenClawConfig;
    consultDelivery?: Partial<TalkConsultReadback>;
    findConsultReply?: (
      scope: SessionTranscriptReadScope,
      runId: string,
      answer: { messageId: string },
    ) => Promise<{ id: string; text: string } | undefined>;
  },
  retainedWriter?: ClientVoiceSessionWriter,
): Promise<{ duplicateOf: string } | undefined> {
  const normalized = {
    ...params,
    sessionTarget: { ...params.sessionTarget },
    text: normalizeVoiceTranscriptText(params.text),
  };
  if (!normalized.text) {
    return Promise.resolve(undefined);
  }
  let duplicateOf: string | undefined;
  return withClientVoiceSessionSettlement(
    async () => {
      const writer = retainedWriter ?? captureClientVoiceSessionWriter(normalized);
      const resources = retainedWriter ? [] : [writer];
      return withClientVoiceSessionResources(resources, async () => {
        await voiceSessionOperations.run(
          operationKey(normalized.agentId, normalized.voiceSessionId),
          async () => {
            await writer.prepare();
            const sessionTarget = {
              ...normalized.sessionTarget,
              agentId: normalized.agentId,
              env: writer.options.env,
            };
            const failureKey = sha256Hex(normalized.entryId);
            const timestamp = normalized.timestamp ?? Date.now();
            const reservation = {
              agentId: normalized.agentId,
              sessionKey: normalized.sessionKey,
              voiceSessionId: normalized.voiceSessionId,
              origin: normalized.origin,
              kind: "reserve" as const,
              failureKey,
              now: Date.now(),
            };
            const appendReserved = async (
              record: ClientVoiceSessionRecord | undefined,
              entry: InternalSessionEntry | undefined,
              target: typeof sessionTarget,
              assertFresh: SessionSourceAssertion,
              workerTranscript = false,
            ) => {
              if (!record) {
                throw new Error("voice session not found");
              }
              const priorDuplicate = record.transcriptDuplicates?.[failureKey];
              if (priorDuplicate) {
                duplicateOf = priorDuplicate;
                return;
              }
              if (!entry?.sessionId) {
                throw new Error(`agent session not found (${normalized.sessionKey})`);
              }
              const transcriptTarget = { ...target, sessionId: entry.sessionId };
              const confirm = (duplicateMessageId?: string) =>
                writer.mutate({
                  agentId: normalized.agentId,
                  sessionKey: normalized.sessionKey,
                  voiceSessionId: normalized.voiceSessionId,
                  kind: "confirm",
                  role: normalized.role,
                  failureKey,
                  ...(duplicateMessageId ? { duplicateOf: duplicateMessageId } : {}),
                  now: Date.now(),
                });
              const eventId = voiceTranscriptEventId(normalized.voiceSessionId, normalized.entryId);
              const { runId: consultRunId, messageId } = normalized.consultDelivery ?? {};
              if (
                normalized.role === "assistant" &&
                consultRunId &&
                messageId &&
                normalized.findConsultReply &&
                target.storePath &&
                record.consultRunIds.includes(consultRunId)
              ) {
                // A lost acknowledgement must not turn already saved speech into a duplicate.
                let reply;
                try {
                  const identity = await prepareSessionTranscriptHydration({
                    ...transcriptTarget,
                    storePath: target.storePath,
                  }).readMaintenance({ operation: "identity", eventId });
                  if (identity.seq === undefined) {
                    reply = await normalized.findConsultReply(transcriptTarget, consultRunId, {
                      messageId,
                    });
                  }
                } catch (error) {
                  console.warn(`[talk] consult reply lookup failed: ${String(error)}`);
                }
                if (
                  reply &&
                  (await attachSpokenResponse(transcriptTarget, {
                    messageId: reply.id,
                    runId: consultRunId,
                    text: normalized.text,
                    spokenResponseOrder: normalized.consultDelivery?.spokenResponseOrder,
                    lifecycleRevision: entry.lifecycleRevision,
                    assertCurrent: assertFresh,
                  }))
                ) {
                  assertFresh();
                  await confirm(reply.id);
                  duplicateOf = reply.id;
                  return;
                }
              }
              const messageOptions = {
                ...(normalized.config ? { config: normalized.config } : {}),
                eventId,
                message: buildPersistedVoiceMessage({
                  role: normalized.role,
                  text: normalized.text,
                  timestamp,
                  provider: record.provider ?? "realtime",
                  providerOwned: normalized.providerOwned,
                }),
                now: timestamp,
              };
              const turn = workerTranscript
                ? await appendExpectedSessionTranscriptTurn(transcriptTarget, {
                    config: normalized.config,
                    keyFormat: "agent-qualified",
                    expectedSessionId: entry.sessionId,
                    selectedSessionId: entry.sessionId,
                    selectedLifecycleRevision: entry.lifecycleRevision,
                    sessionFile: normalized.sessionTarget.sessionKey,
                    assertCurrent: assertFresh,
                    sessionLifecyclePatch:
                      normalized.role === "user" ? { lastInteractionAt: Date.now() } : undefined,
                    messages: [messageOptions],
                    voiceTranscript: {
                      agentId: normalized.agentId,
                      sessionKey: normalized.sessionKey,
                      voiceSessionId: normalized.voiceSessionId,
                      failureKey,
                      role: normalized.role,
                    },
                  })
                : undefined;
              const appended = workerTranscript
                ? turn?.appendedMessages[0]
                : await appendTranscriptMessage(transcriptTarget, {
                    ...messageOptions,
                    preparation: { source: composeSessionSourceAssertion([assertFresh]) },
                  });
              if (!appended) {
                throw new Error("agent session changed before voice transcript append");
              }
              if (appended.appended) {
                await publishTranscriptUpdate(transcriptTarget, {
                  message: appended.message,
                  messageId: appended.messageId,
                  ...(appended.anchor ? { anchor: appended.anchor } : {}),
                });
              }

              if (!workerTranscript) {
                await confirm();
              }
            };
            const memory = await acquireSessionActorStorage(sessionTarget, {
              lifetime: {
                assertCurrent: writer.assertCurrent,
                assertReadable: writer.assertCurrent,
              },
              authority: { assertCurrent: writer.assertCurrent, authorize() {} },
            });
            if (memory || isIncognitoSessionKey(sessionTarget.sessionKey)) {
              if (!memory) {
                throw new Error(`agent session not found (${normalized.sessionKey})`);
              }
              try {
                await runWithSessionActorStorage(memory, async () => {
                  const entry = memory.actor.snapshot(memory.authority)?.entry;
                  if (!entry?.sessionId) {
                    throw new Error(`agent session not found (${normalized.sessionKey})`);
                  }
                  const record = await writer.mutate(reservation);
                  const assertFresh = () => {
                    writer.assertCurrent();
                    const current = memory.actor.snapshot(memory.authority)?.entry;
                    if (
                      current?.sessionId !== entry.sessionId ||
                      current.lifecycleRevision !== entry.lifecycleRevision
                    ) {
                      throw new Error("agent session changed before voice transcript append");
                    }
                  };
                  await appendReserved(
                    record,
                    entry,
                    { ...sessionTarget, storePath: memory.path },
                    assertFresh,
                    false,
                  );
                });
              } finally {
                await memory.actor.release();
              }
              return;
            }
            const transcriptStore = resolveUnsuffixedSqliteTargetFromSessionStorePath(
              sessionTarget.storePath ||
                resolveOpenClawAgentSqlitePath({
                  agentId: normalized.agentId,
                  env: writer.options.env,
                }),
            );
            const sharesVoiceStore =
              (transcriptStore.agentId || transcriptStore.shared) &&
              transcriptStore.path === writer.options.path;
            if (sharesVoiceStore) {
              const prepared = await writer.mutate(
                { ...reservation, transcriptSessionKey: sessionTarget.sessionKey },
                (record, entry) => ({ record, entry }),
              );
              await appendReserved(
                prepared.record,
                prepared.entry,
                {
                  ...sessionTarget,
                  storePath: writer.options.path,
                },
                writer.assertCurrent,
                true,
              );
            } else {
              let physicalSource: DatabasePathIdentity | undefined;
              await withSessionEntryReadOnlyInWorker(
                sessionTarget,
                writer.assertCurrent,
                async (read, source) => {
                  if (!read.ok) {
                    throw read.error;
                  }
                  if (!read.value?.sessionId) {
                    throw new Error(`agent session not found (${normalized.sessionKey})`);
                  }
                  const readCustody = [
                    ...(source.readCustody ? [source.readCustody] : []),
                    ...(physicalSource
                      ? [
                          {
                            sourcePath: physicalSource.canonicalPath,
                            candidates: [
                              {
                                path: physicalSource.canonicalPath,
                                physicalPath: physicalSource.canonicalPath,
                                identity: physicalSource,
                              },
                            ],
                          },
                        ]
                      : []),
                  ];
                  const record = await writer.mutate(reservation);
                  source.assertCurrent();
                  await appendReserved(
                    record,
                    read.value,
                    { ...sessionTarget, ...source.scope },
                    Object.assign(() => writer.assertCurrent(), {
                      prepareSessionSource: async () => ({
                        checks: [],
                        readCustody,
                        assertCurrent: writer.assertCurrent,
                      }),
                    }),
                    physicalSource?.key === writer.identity.key &&
                      physicalSource.birthtime === writer.identity.birthtime,
                  );
                },
                (_database, identity) => {
                  physicalSource = identity;
                },
              );
            }
          },
          { weight: normalized.text.length },
        );
        return duplicateOf ? { duplicateOf } : undefined;
      });
    },
    undefined,
    retainedWriter?.settlementContext,
  );
}

export function appendClientVoiceTranscript(
  params: Omit<Parameters<typeof appendVoiceTranscript>[0], "origin">,
  retainedWriter?: ClientVoiceSessionWriter,
): ReturnType<typeof appendVoiceTranscript> {
  return appendVoiceTranscript({ ...params, origin: "client" }, retainedWriter);
}

export async function flushClientVoiceSessionWrites(
  params: {
    agentId: string;
    voiceSessionId: string;
  },
  retainedWriter?: ClientVoiceSessionWriter | null,
): Promise<void> {
  if (retainedWriter === null) {
    await voiceSessionOperations.flush(operationKey(params.agentId, params.voiceSessionId));
    return;
  }
  const writer = retainedWriter ?? captureClientVoiceSessionWriter(params);
  const resources = retainedWriter ? [] : [writer];
  await withClientVoiceSessionResources(resources, async () => {
    await voiceSessionOperations.flush(operationKey(params.agentId, params.voiceSessionId));
    await runOpenClawAgentWriteAdmission(writer.options, async () => {
      await writer.prepare();
      writer.assertCurrent();
    });
  });
}

export function appendRelayVoiceTranscript(
  params: Omit<Parameters<typeof appendVoiceTranscript>[0], "origin">,
  retainedWriter?: ClientVoiceSessionWriter,
): ReturnType<typeof appendVoiceTranscript> {
  return appendVoiceTranscript({ ...params, origin: "relay" }, retainedWriter);
}

const digestOptions = createClientVoiceMutationDigestDeliveryOptions(
  () => voiceSessionByRunId,
  captureClientVoiceSessionSettlement,
);
const mutationDigestDeliveryOwner = new ClientVoiceMutationDigestOwner(digestOptions);

async function closeClientVoiceSessionInternal(params: {
  writer: ClientVoiceSessionWriter;
  physicalSource?: ClientVoiceSessionSource;
  expectedOrigin?: "client";
  agentId: string;
  sessionKey: string;
  voiceSessionId: string;
  config: OpenClawConfig;
  transcriptFailurePolicy: "require-success" | "retain-and-close";
  now?: number;
  staleBefore?: number;
}): Promise<boolean> {
  const now = params.now ?? Date.now();
  const closed = await params.writer.mutate({
    kind: "close",
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    voiceSessionId: params.voiceSessionId,
    transcriptFailurePolicy: params.transcriptFailurePolicy,
    expectedOrigin: params.expectedOrigin,
    staleBefore: params.staleBefore,
    now,
  });
  if (!closed) {
    return false;
  }
  mutationDigestDeliveryOwner.record({
    agentId: params.agentId,
    voiceSessionId: params.voiceSessionId,
    context: { config: params.config, source: params.writer.source },
  });
  return true;
}

export async function closeClientVoiceSession(
  params: {
    agentId: string;
    sessionKey: string;
    voiceSessionId: string;
    config: OpenClawConfig;
    now?: number;
    expectedOrigin?: "client";
  },
  retainedWriter?: ClientVoiceSessionWriter,
): Promise<void> {
  await closeVoiceSessionOperationOwner(
    {
      ...params,
      transcriptFailurePolicy: "require-success",
    },
    retainedWriter,
  );
}

export async function closeRelayVoiceSessionRecord(
  params: {
    agentId: string;
    sessionKey: string;
    voiceSessionId: string;
    config: OpenClawConfig;
  },
  retainedWriter?: ClientVoiceSessionWriter,
): Promise<void> {
  await closeVoiceSessionOperationOwner(
    {
      ...params,
      transcriptFailurePolicy: "retain-and-close",
    },
    retainedWriter,
  );
}

export async function closeStaleClientVoiceSessions(params: {
  agentId: string;
  config: OpenClawConfig;
  excludeVoiceSessionId?: string;
  now?: number;
  warn?: (message: string) => void;
}): Promise<number> {
  const now = params.now ?? Date.now();
  const physicalSource = captureClientVoiceSessionSource(params.agentId);
  await physicalSource.prepare();
  mutationDigestDeliveryOwner.retryAgent(params.agentId, {
    config: params.config,
    source: physicalSource,
  });
  const stale = await lookupClientVoiceSessions(
    {
      kind: "stale",
      agentId: params.agentId,
      updatedBefore: now - STALE_AFTER_MS,
      excludeVoiceSessionId: params.excludeVoiceSessionId,
    },
    physicalSource.options,
  );
  let closed = 0;
  for (const record of stale) {
    try {
      const didClose = await closeVoiceSessionOperationOwner({
        agentId: params.agentId,
        physicalSource,
        sessionKey: record.sessionKey,
        voiceSessionId: record.voiceSessionId,
        config: params.config,
        now,
        staleBefore: now - STALE_AFTER_MS,
        transcriptFailurePolicy: "require-success",
      });
      if (didClose) {
        closed += 1;
      }
    } catch (error) {
      params.warn?.(
        `failed to close stale voice session ${record.voiceSessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return closed;
}

const clientVoiceSessionTesting = {
  readRecord,
  digestDeliveryPolicy: CLIENT_VOICE_MUTATION_DIGEST_POLICY,
  reset(): void {
    for (const [runId, owner] of voiceSessionByRunId) {
      retireClientVoiceRun(runId, owner, false);
    }
    voiceSessionOperations.clear();
    mutationDigestDeliveryOwner.clear();
    unsubscribeToolEffects?.();
    unsubscribeToolEffects = undefined;
    unsubscribeRunCompletion?.();
    unsubscribeRunCompletion = undefined;
  },
};

if (process.env.VITEST || process.env.NODE_ENV === "test") {
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("openclaw.clientVoiceSessionTestApi")] =
    clientVoiceSessionTesting;
}
