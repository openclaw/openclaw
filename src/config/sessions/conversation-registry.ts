import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok } from "@openclaw/normalization-core/result";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { createSqliteWorkerOperationAdmission } from "../../infra/sqlite-worker-operation-admission.js";
import { normalizeConversationPeerId } from "../../routing/conversation-ref.js";
import {
  withOpenClawAgentDatabaseReadOnly,
  type OpenClawAgentReadOnlyDatabase,
} from "../../state/openclaw-agent-db-readonly.js";
import { getOpenClawAgentDatabaseIfOpen } from "../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import type { AgentDatabaseRequestExecutionSource } from "../../state/openclaw-agent-execution-admission-contract.js";
import type { AgentDatabaseOperations } from "../../state/openclaw-agent-execution-contract.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import { captureOpenClawStateReadWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { resolveStateDir } from "../state-dir.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { retainConversationBindingFacts } from "./conversation-binding-facts.js";
import type { ConversationIdentity } from "./conversation-identity.js";
import {
  isUnobservedDirectParticipant,
  normalizeStoredConversationRef,
} from "./conversation-record-policy.js";
import type { ConversationReadQuery, ConversationRecord } from "./conversation-registry.types.js";
import { resolveSessionStorePathCore } from "./paths.js";
import { withConversationPublication } from "./session-accessor.sqlite-conversation-publication.js";
import { selectConversationRowsFromDatabase } from "./session-accessor.sqlite-conversation-read.js";
import { resolveSqliteReadScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import type { SessionActorMemoryConversationRegistration } from "./session-actor-memory-conversation-contract.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { readSessionActorStorageResult } from "./session-actor-storage-result.js";
import { withSessionStoreReaderInWorker } from "./session-entry-read-runtime.js";
import { retainSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import { canonicalTelegramGeneralTopicAddress } from "./telegram-general-topic-identity.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";

const conversationAuthority = { assertCurrent() {}, authorize() {} };

export type { ConversationRecord } from "./conversation-registry.types.js";

export type ConversationRegistryScope = {
  agentId: string;
  /** Physical schema owner captured with an exact store locator. */
  databaseAgentId?: string;
  env?: NodeJS.ProcessEnv;
  storePath?: string;
};

export type PreparedConversationRegistryScope = {
  agentId: string;
  databaseAgentId: string;
  env: NodeJS.ProcessEnv;
  storePath: string;
};

export async function prepareConversationRegistryScope(params: {
  agentId: string;
  config: OpenClawConfig;
}): Promise<PreparedConversationRegistryScope> {
  const input = {
    agentId: params.agentId,
    storePath: resolveSessionStorePathCore(params.config.session?.store, {
      agentId: params.agentId,
    }),
  };
  const memory = captureSessionActorStorageOwner(input, conversationAuthority);
  if (memory) {
    return {
      agentId: memory.agentId,
      databaseAgentId: memory.agentId,
      storePath: memory.path,
      env: captureSessionTranscriptStorageEnvironment(process.env),
    };
  }
  return withConversationRead(input, async ({ database, logicalAgentId }) => ({
    agentId: logicalAgentId,
    databaseAgentId: database.agentId,
    storePath: database.path,
    env: database.env,
  }));
}

function withConversationRead<T>(
  input: ConversationRegistryScope,
  read: Parameters<typeof withSessionStoreReaderInWorker<T>>[1],
): Promise<T> {
  const env = captureSessionTranscriptStorageEnvironment(input.env ?? process.env);
  const storePath = path.resolve(
    input.storePath ?? resolveSessionStorePathCore(undefined, { agentId: input.agentId, env }),
  );
  const context = captureOpenClawStateReadWorkerContext({ env });
  return withSessionStoreReaderInWorker(
    { agentId: input.agentId, storePath, env },
    async (owner) => {
      if (input.databaseAgentId && owner.database.agentId !== input.databaseAgentId) {
        throw new Error("Conversation database owner changed. Retry the request.");
      }
      const result = await read(owner);
      owner.assertCurrent();
      return result;
    },
    {
      dataOnly: true,
      logical: {
        assertCurrent() {
          context.maintenanceScope?.assertAdmission();
          context.admission.assertCurrent();
        },
      },
    },
  );
}

function readConversationsAsync(
  scope: ConversationRegistryScope,
  query: ConversationReadQuery,
): Promise<ConversationRecord[]> {
  const selected = captureSessionActorStorageOwner(
    {
      agentId: scope.databaseAgentId ?? scope.agentId,
      storePath: scope.storePath,
      env: scope.env,
    },
    conversationAuthority,
  );
  if (selected) {
    const capturedQuery = structuredClone(query);
    if (
      selected.binding &&
      selected.agentId === selected.binding.agentId &&
      selected.path === selected.binding.path
    ) {
      return selected.binding.actor.storage!.read(
        { type: "session.conversation.read", input: capturedQuery },
        selected.authority,
      );
    }
    return (
      selected.owner?.readConversationAfterWrites(
        { type: "session.conversation.read", input: capturedQuery },
        selected.authority,
      ) ?? Promise.resolve([])
    );
  }
  return withConversationRead(scope, ({ reader, database }) =>
    reader.readConversations({ query, env: database.env }),
  );
}

/** Capture once; final effects consume the conversation writer's published current bindings. */
export async function captureConversationBindingFacts(
  scope: ConversationRegistryScope,
  conversationRefs: readonly string[],
) {
  const refs = [...new Set(conversationRefs.map(normalizeStoredConversationRef))];
  const memory = captureSessionActorStorageOwner(
    { agentId: scope.databaseAgentId ?? scope.agentId, storePath: scope.storePath, env: scope.env },
    conversationAuthority,
  );
  if (memory) {
    let active = true;
    return {
      currentSessionKey(conversationRef: string): string | null {
        if (!active) {
          throw new Error("Conversation binding reader was released");
        }
        const input = { conversationRef, currentBindingOnly: true, limit: 1 };
        const rows =
          memory.binding &&
          memory.agentId === memory.binding.agentId &&
          memory.path === memory.binding.path
            ? memory.binding.actor.storage!.readCurrent(
                { type: "session.conversation.read", input },
                memory.authority,
              )
            : (
                memory.owner ??
                memorySessionActorOwners.read({
                  agentId: memory.agentId,
                  path: memory.path,
                })
              )?.readConversations(input, memory.authority);
        return rows?.[0]?.sessionKey ?? null;
      },
      release() {
        active = false;
      },
    };
  }
  let releaseFacts: (() => void) | undefined;
  let retained: ReturnType<typeof retainSessionHistoryWorkerDatabase> | undefined;
  const release = () => {
    releaseFacts?.();
    retained?.release();
  };
  try {
    return await withConversationRead(scope, async ({ reader, database, assertCurrent }) => {
      const facts = retainConversationBindingFacts(refs, database.path);
      releaseFacts = () => facts.release();
      retained = retainSessionHistoryWorkerDatabase(database);
      const snapshot = await reader.readConversationBindings({
        conversationRefs: refs,
        env: database.env,
      });
      facts.acknowledge(snapshot);
      return {
        currentSessionKey(conversationRef: string) {
          assertCurrent();
          return facts.currentSessionKey(conversationRef);
        },
        release,
      };
    });
  } catch (error) {
    release();
    throw error;
  }
}

export function pinConversationDatabaseScope(input: ConversationRegistryScope) {
  const env = { ...(input.env ?? process.env) };
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const options =
    input.databaseAgentId && input.storePath
      ? { agentId: input.databaseAgentId, path: input.storePath, env }
      : toDatabaseOptions(resolveSqliteReadScope({ ...input, env }));
  const storePath = resolveOpenClawAgentSqlitePath(options);
  return {
    options: { ...options, path: storePath },
    scope: { ...input, databaseAgentId: options.agentId, storePath, env },
  };
}

function selectConversationRows(
  scope: ConversationRegistryScope,
  options: Parameters<typeof selectConversationRowsFromDatabase>[1] = {},
): ConversationRecord[] {
  const selected = captureSessionActorStorageOwner(
    {
      agentId: scope.databaseAgentId ?? scope.agentId,
      storePath: scope.storePath,
      env: scope.env,
    },
    conversationAuthority,
  );
  if (selected) {
    if (
      selected.binding &&
      selected.agentId === selected.binding.agentId &&
      selected.path === selected.binding.path
    ) {
      return selected.binding.actor.storage!.readCurrent(
        { type: "session.conversation.read", input: options },
        selected.authority,
      );
    }
    return selected.owner?.readConversations(options, selected.authority) ?? [];
  }
  const resolved = resolveSqliteReadScope({
    agentId: scope.agentId,
    ...(scope.env ? { env: scope.env } : {}),
    ...(scope.storePath ? { storePath: scope.storePath } : {}),
  });
  const databaseOptions = toDatabaseOptions(resolved);
  const readRows = (database: OpenClawAgentReadOnlyDatabase): ConversationRecord[] =>
    selectConversationRowsFromDatabase(database, options);
  const held = getOpenClawAgentDatabaseIfOpen(databaseOptions);
  // Commit guards must see the owning transaction's rows without opening a
  // separate connection that would hide uncommitted conversation changes.
  if (held?.db.isTransaction) {
    return readRows(held);
  }
  const read = withOpenClawAgentDatabaseReadOnly(readRows, databaseOptions);
  return read.found ? read.value : [];
}

/** Catalogs routable addresses in the existing agent writer without creating sessions. */
export async function registerConversationAddresses(
  scope: ConversationRegistryScope,
  identities: readonly ConversationIdentity[],
  discoveredAt = Date.now(),
  selectEligible: (identities: readonly ConversationIdentity[]) => readonly boolean[] = (values) =>
    values.map(() => true),
  query?: ConversationReadQuery,
): Promise<ConversationRecord[] | undefined> {
  if (identities.length === 0) {
    return undefined;
  }
  const memory = captureSessionActorStorageOwner(
    {
      agentId: scope.databaseAgentId ?? scope.agentId,
      storePath: scope.storePath,
      env: scope.env,
    },
    conversationAuthority,
  );
  if (memory) {
    const binding =
      memory.binding &&
      memory.binding.agentId === memory.agentId &&
      memory.binding.path === memory.path
        ? memory.binding
        : undefined;
    if (!binding) {
      const owner =
        memory.owner ??
        memorySessionActorOwners.get({ agentId: memory.agentId, path: memory.path });
      return owner.mutateConversation(
        { type: "session.conversation.register", input: { identities, discoveredAt, query } },
        memory.authority,
        selectEligible,
      );
    }
    return readSessionActorStorageResult(
      await binding.actor.storage!.mutate(
        {
          type: "session.conversation.register",
          input: { identities, discoveredAt, query },
        },
        {
          ...memory.authority,
          authorize(stage, facts, publication) {
            memory.authority.authorize(stage, facts, publication);
            if (isRecord(publication) && publication.kind === "session.conversation.registration") {
              // SAFETY: The paired registry command owns this synchronous publication.
              const registration = publication as SessionActorMemoryConversationRegistration;
              registration.eligible = selectEligible(structuredClone(registration.identities));
            }
          },
        },
      ),
    );
  }
  const { options } = pinConversationDatabaseScope(scope);
  const input = {
    identities,
    discoveredAt,
    query,
  };
  const selectCurrent = () => {
    const selected = selectEligible(input.identities);
    if (selected.length !== input.identities.length) {
      throw new Error("Conversation route owner returned an incomplete eligibility selection");
    }
    return selected;
  };
  const assertCurrent = () => {
    if (!selectCurrent().every(Boolean)) {
      throw new Error("Conversation route ownership changed during discovery");
    }
  };
  const source: AgentDatabaseRequestExecutionSource = {
    assertCurrent() {},
    createAdmission(binding) {
      return () => ({
        nativeLocations: binding.nativeLocations,
        admission: createSqliteWorkerOperationAdmission((request, grant) => {
          binding.authorize(request);
          if (request.stage === "transaction" || request.stage === "commit") {
            assertCurrent();
          }
          if (!grant()) {
            throw new Error("Conversation registration authority expired");
          }
        }, binding.attachment),
      });
    },
  };
  const captured = captureOpenClawAgentDatabaseExecutionAsync(options).then(
    (execution) => ok(execution),
    (error: unknown) => err<never, unknown>(error),
  );
  try {
    return await runOpenClawAgentWorkerWrite(options, async () => {
      const acquired = await captured;
      if (!acquired.ok) {
        throw acquired.error;
      }
      const execution = acquired.value;
      const eligible = selectCurrent();
      input.identities = input.identities.filter((_, index) => eligible[index]);
      if (input.identities.length === 0) {
        return undefined;
      }
      // Reuse the acknowledged native generation; the write still refreshes under BEGIN.
      if (!execution.capturePreparedGenerationClaim()) {
        await execution.prepare(source);
      }
      return await execution.runExisting(
        {
          ...source,
          createAdmission(binding) {
            // Preparation commits schema facts before a catalogue generation can be claimed.
            return withConversationPublication(
              source.createAdmission(binding),
              () => binding.assertCurrent(),
              () => ({
                ...execution.captureGenerationClaim(),
                canonicalPath: execution.fileIdentity!.nativeLocation,
              }),
              () => [
                ...new Set(
                  input.identities.map((identity) =>
                    JSON.stringify(["catalogue", identity.conversationRef]),
                  ),
                ),
              ],
            );
          },
        },
        (worker) => worker.execute({ type: "conversation.register", input }),
      );
    });
  } finally {
    const acquired = await captured;
    if (acquired.ok) {
      await acquired.value.release();
    }
  }
}

/** Initiate under the writer grant; settle network work after releasing its transaction and FIFO. */
export async function withConversationAuthority<T>(
  scope: ConversationRegistryScope,
  query: AgentDatabaseOperations["conversation.authority"]["input"],
  select: (
    facts: AgentDatabaseOperations["conversation.authority"]["output"],
  ) => () => T | Promise<T>,
): Promise<T> {
  const memory = captureSessionActorStorageOwner(
    {
      agentId: scope.databaseAgentId ?? scope.agentId,
      storePath: scope.storePath,
      env: scope.env,
    },
    conversationAuthority,
  );
  if (memory) {
    const binding =
      memory.binding &&
      memory.binding.agentId === memory.agentId &&
      memory.binding.path === memory.path
        ? memory.binding
        : undefined;
    const request = {
      type: "session.conversation.authority" as const,
      input: structuredClone(query),
    };
    const facts = binding
      ? binding.actor.storage!.readCurrent(request, memory.authority)
      : (memory.owner?.readConversation(request, memory.authority) ?? {
          operation: undefined,
          conversation: undefined,
        });
    return await select(facts)();
  }
  const { options } = pinConversationDatabaseScope(scope);
  const captured = captureOpenClawAgentDatabaseExecutionAsync(options).then(
    (execution) => ok(execution),
    (error: unknown) => err<never, unknown>(error),
  );
  let consumed: Promise<{ ok: true; value: T } | { ok: false; error: unknown }> | undefined;
  try {
    try {
      await runOpenClawAgentWorkerWrite(options, async () => {
        const acquired = await captured;
        if (!acquired.ok) {
          throw acquired.error;
        }
        const execution = acquired.value;
        const settled = await execution.runExisting(
          {
            assertCurrent() {},
            createAdmission(binding) {
              return () => ({
                nativeLocations: binding.nativeLocations,
                admission: createSqliteWorkerOperationAdmission((request, grant) => {
                  binding.authorize(request);
                  let consume: (() => void) | undefined;
                  if (request.stage === "commit") {
                    const publication = isRecord(request.facts) && request.facts.publication;
                    if (
                      consumed ||
                      !isRecord(publication) ||
                      publication.kind !== "conversation-authority" ||
                      !isRecord(publication.facts)
                    ) {
                      throw new Error("Conversation authority omitted its transaction facts");
                    }
                    const facts =
                      // SAFETY: The private command supplies these facts under its validated identity.
                      publication.facts as AgentDatabaseOperations["conversation.authority"]["output"];
                    const initiate = select(facts);
                    consume = () => {
                      consumed = new Promise<T>((resolve) => {
                        resolve(initiate());
                      }).then(
                        (value) => ({ ok: true as const, value }),
                        (error: unknown) => ({ ok: false as const, error }),
                      );
                    };
                  }
                  if (!grant(consume)) {
                    throw new Error("Conversation read authority expired");
                  }
                }, binding.attachment),
              });
            },
          },
          (worker) => worker.execute({ type: "conversation.authority", input: query }),
        );
        if (!consumed && settled !== undefined) {
          throw new Error("Conversation authority omitted its transaction grant");
        }
      });
    } finally {
      const acquired = await captured;
      if (acquired.ok) {
        await acquired.value.release();
      }
    }
  } catch (cause) {
    if (!consumed) {
      throw cause;
    }
    await consumed;
    const error = new SqliteWorkerError(
      "Conversation authority settlement failed after dispatch initiation",
      "outcome-unknown",
    );
    error.cause = cause;
    throw error;
  }
  if (!consumed) {
    return await select({ operation: undefined, conversation: undefined })();
  }
  const outcome = await consumed;
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.value;
}

/** Lists stable external addresses for one agent, newest activity first. */
export function listConversations(
  scope: ConversationRegistryScope,
  options: { channel?: string; limit?: number } = {},
): Promise<ConversationRecord[]> {
  return readConversationsAsync(scope, options);
}

export async function readConversation(
  scope: ConversationRegistryScope,
  conversationRef: string,
): Promise<ConversationRecord | undefined> {
  return (await readConversationsAsync(scope, { conversationRef, limit: 1 }))[0];
}

/** Reads only an authoritative association on an address's current session window. */
export function resolveCurrentConversationSession(
  scope: ConversationRegistryScope,
  conversationRef: string,
  currentSession?: { sessionKey: string; sessionId: string },
): { sessionKey: string; sessionId: string } | undefined {
  const [conversation] = selectConversationRows(scope, {
    conversationRef,
    currentBindingOnly: true,
    currentSession,
    limit: 1,
  });
  return conversation?.sessionKey && conversation.sessionId
    ? { sessionKey: conversation.sessionKey, sessionId: conversation.sessionId }
    : undefined;
}

/** Reads an address's current binding through the existing session reader worker. */
export async function resolveCurrentConversationSessionAsync(
  scope: ConversationRegistryScope,
  conversationRef: string,
): Promise<{ sessionKey: string; sessionId: string } | undefined> {
  const [conversation] = await readConversationsAsync(scope, {
    conversationRef,
    currentBindingOnly: true,
    limit: 1,
  });
  return conversation?.sessionKey && conversation.sessionId
    ? { sessionKey: conversation.sessionKey, sessionId: conversation.sessionId }
    : undefined;
}

/** Finds the one chat session (inbound or exact route bound) for recorded delivery coordinates. */
export async function resolveCurrentConversationByDelivery(
  scope: ConversationRegistryScope,
  address: { channel: string; accountId: string; target: string; threadId?: string },
): Promise<
  | { conversation?: ConversationRecord; ambiguous?: false }
  | { ambiguous: true; primaryToConfirm?: ConversationRecord }
> {
  const canonical = canonicalTelegramGeneralTopicAddress({
    channel: address.channel,
    kind: "group",
    peerId: normalizeConversationPeerId(address.channel, address.target),
    deliveryTarget: address.target,
    threadId: address.threadId,
  });
  const conversations = await readConversationsAsync(scope, {
    channel: address.channel,
    deliveryAddress: {
      accountId: address.accountId,
      targets:
        canonical && canonical.deliveryTarget !== address.target
          ? [address.target, canonical.deliveryTarget]
          : [address.target],
      threadId: address.threadId,
    },
    currentBindingOnly: true,
  });
  const conversation = conversations[0];
  if (
    conversations.some(
      (candidate) =>
        candidate.sessionKey !== conversation?.sessionKey ||
        candidate.sessionId !== conversation?.sessionId ||
        candidate.conversationRef !== conversation?.conversationRef,
    )
  ) {
    // Only an exact channel route can distinguish a group or channel from a stale DM hint.
    // Two primary bindings, two DMs, or an observed participant are genuinely ambiguous.
    const primary = conversations.find((row) => row.role === "primary" && row.kind !== "direct");
    if (
      primary &&
      conversations.every((row) => row === primary || isUnobservedDirectParticipant(row))
    ) {
      return { ambiguous: true, primaryToConfirm: primary };
    }
    return { ambiguous: true };
  }
  return { conversation };
}

/** Finds an unambiguous live owner recorded under the channel's native conversation id. */
export async function resolveCurrentConversationByNativeChannel(
  scope: ConversationRegistryScope,
  address: { channel: string; accountId: string; nativeChannelId: string },
): Promise<{ conversation?: ConversationRecord; ambiguous?: true }> {
  const conversations = await readConversationsAsync(scope, {
    channel: address.channel,
    nativeChannelId: address.nativeChannelId,
    currentBindingOnly: true,
  });
  const conversation = conversations[0];
  if (
    conversations.some(
      (candidate) =>
        candidate.sessionKey !== conversation?.sessionKey ||
        candidate.sessionId !== conversation?.sessionId ||
        candidate.conversationRef !== conversation?.conversationRef,
    )
  ) {
    return { ambiguous: true };
  }
  return { conversation };
}

/** Reads only the primary address bound to this exact current session window. */
export async function resolveCurrentSessionPrimaryConversation(
  scope: ConversationRegistryScope & { sessionId: string; sessionKey: string },
): Promise<ConversationRecord | undefined> {
  const [conversation] = await readConversationsAsync(scope, {
    primarySession: { sessionId: scope.sessionId, sessionKey: scope.sessionKey },
  });
  return conversation?.sessionId === scope.sessionId && conversation.sessionKey === scope.sessionKey
    ? conversation
    : undefined;
}
