import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { validateWorkspaceFilesystemEvidence } from "../../agents/workspace-state-guard.js";
import { parseAgentSessionKey, toAgentStoreSessionKey } from "../../routing/session-key.js";
import type { ConversationReadQuery } from "./conversation-registry.types.js";
import type {
  SessionActor,
  SessionActorAuthority,
  SessionActorFactory,
  SessionActorLifetime,
  SessionActorOutcome,
  SessionActorPhaseResults,
  SessionActorStorage,
} from "./session-actor-contract.js";
import { createSessionActorWithExecutor } from "./session-actor-executor.js";
import {
  createSessionActorMemoryConversations,
  cloneSessionActorMemoryConversations,
} from "./session-actor-memory-conversation-contract.js";
import { createSessionActorMemoryConversationOwner } from "./session-actor-memory-conversation-owner.js";
import {
  selectSessionActorMemoryConversations,
  syncSessionActorMemoryConversations,
} from "./session-actor-memory-conversation.js";
import type {
  MemoryOwnerOptions,
  MemorySessionActorOwner,
} from "./session-actor-memory-owner-contract.js";
import { createSessionActorMemoryPending } from "./session-actor-memory-pending.js";
import { publishSessionActorMemoryChanges } from "./session-actor-memory-publication.js";
import { registerMemorySessionActorHandle } from "./session-actor-memory-registry.js";
import { validateSessionActorMemorySources } from "./session-actor-memory-sources.js";
import {
  advanceSessionActorMemoryState,
  cloneSessionActorMemoryState,
  createSessionActorMemoryState,
  type SessionActorMemoryRecord,
} from "./session-actor-memory-state.js";
import { createSessionActorMemoryStorage } from "./session-actor-memory-storage.js";
import { createSessionActorMemoryTranscript } from "./session-actor-memory-transcript.js";
import {
  applySessionActorPhaseWithBackend,
  SessionActorStaleStateError,
  type SessionActorMutation,
} from "./session-actor-phase.js";
import { createSessionActorCommittedOutcome } from "./session-actor-receipt.js";
import type { SessionActorStorageReads } from "./session-actor-storage-contract.js";
import {
  matchesSessionEntryKey,
  type SessionEntryKeySelection,
} from "./session-entry-key-selection.js";
import {
  attachSessionEntrySnapshots,
  type SessionEntryProjection,
} from "./session-entry-snapshot-values.js";
import type { SessionSourcePredicate } from "./session-source-authority.js";
import { prepareSessionStoreCandidatesInWorker } from "./session-transcript-worker-resources.js";
import type { InternalSessionEntry } from "./types.js";

function errorFacts(error: unknown) {
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: "Error", message: "Session actor command failed" };
}

export function createMemorySessionActorOwner(
  options: MemoryOwnerOptions,
): MemorySessionActorOwner {
  const identity = Object.freeze({
    kind: "memory" as const,
    handle: randomUUID(),
    incarnation: randomUUID(),
  });
  let conversations = createSessionActorMemoryConversations();
  const sessions = new Map<string, SessionActorMemoryRecord>();
  const children = new Map<string, Set<string>>();
  const childKeys = (parents: Iterable<string>) => {
    const keys = new Set<string>();
    for (const parent of parents) {
      for (const key of children.get(parent) ?? []) {
        keys.add(key);
      }
    }
    return keys;
  };
  const updateChildKeys = (
    key: string,
    before?: InternalSessionEntry,
    after?: InternalSessionEntry,
  ) => {
    if (
      before?.parentSessionKey === after?.parentSessionKey &&
      before?.spawnedBy === after?.spawnedBy
    ) {
      return;
    }
    for (const parent of [before?.parentSessionKey, before?.spawnedBy]) {
      if (!parent) {
        continue;
      }
      const links = children.get(parent);
      links?.delete(key);
      if (links?.size === 0) {
        children.delete(parent);
      }
    }
    for (const parent of [after?.parentSessionKey, after?.spawnedBy]) {
      if (!parent) {
        continue;
      }
      const links = children.get(parent) ?? new Set<string>();
      links.add(key);
      children.set(parent, links);
    }
  };
  let nextSearchOrder = 0;
  const prepareInstall = (
    state: import("./session-actor-memory-state.js").SessionActorMemoryState,
  ) => {
    for (const window of [state, ...state.historicalWindows.values()]) {
      for (const row of window.events) {
        if (row.searchOrder === undefined) {
          row.createdAt ??= Date.now();
          row.searchOrder = nextSearchOrder++;
        }
      }
    }
  };
  let queue = Promise.resolve();
  const enqueue = <T>(run: () => T | Promise<T>): Promise<T> => {
    const result = queue.then(run);
    queue = result.then(
      () => {},
      () => {},
    );
    return result;
  };
  let closed = false;
  const assertOpen = () => {
    if (closed) {
      throw new Error("Incognito session actor owner is closed");
    }
  };
  const factory: SessionActorFactory = {
    async acquire(requestedTarget, lifetime) {
      lifetime.assertAdmission?.();
      lifetime.assertCurrent();
      assertOpen();
      if (!isDeepStrictEqual(requestedTarget.database, identity)) {
        throw new Error("Incognito session actor target differs from its memory owner");
      }
      const { sessionKey } = requestedTarget;
      if (
        parseAgentSessionKey(sessionKey)?.agentId !== options.agentId ||
        toAgentStoreSessionKey({ agentId: options.agentId, requestKey: sessionKey }) !== sessionKey
      ) {
        throw new Error("Memory session actors require a canonical session key for their agent");
      }
      const target = structuredClone(requestedTarget);
      let selected = sessions.get(sessionKey);
      if (!selected) {
        selected = { state: createSessionActorMemoryState(target), closed: false };
        sessions.set(sessionKey, selected);
      }
      const session = selected;
      const current = () => {
        assertOpen();
        if (session.closed) {
          throw new Error("Incognito session actor is closed");
        }
        return session.state;
      };
      const actor = createSessionActorWithExecutor({
        target,
        lifetime: {
          ...lifetime,
          assertCurrent() {
            current();
            lifetime.assertCurrent();
          },
          assertReadable() {
            current();
            lifetime.assertReadable();
          },
        },
        createExecutor(guards) {
          const snapshot = (authority: SessionActorAuthority) => {
            const hot = structuredClone(current().hot);
            authority.authorize("commit", hot);
            guards.assertReadable();
            authority.assertCurrent();
            return hot;
          };
          return {
            storage: createSessionActorMemoryStorage({
              ...options,
              target,
              sessions,
              current,
              enqueue,
              guards,
              acquire: (requestedKey, acquiredLifetime = lifetime) =>
                factory.acquire({ database: identity, sessionKey: requestedKey }, acquiredLifetime),
              prepareInstall,
              childKeys,
              updateChildKeys,
              conversations: () => conversations,
              installConversations: (value) => {
                conversations = value;
              },
            }),
            snapshot,
            snapshotEntry: snapshot,
            read: (authority) => enqueue(() => snapshot(authority)),
            command: (phase, input, authority, observer) =>
              enqueue(async () => {
                type Value = SessionActorPhaseResults[typeof phase];
                try {
                  const before = current();
                  if (input.expected && !isDeepStrictEqual(input.expected, before.hot.version)) {
                    return {
                      kind: "stale-version",
                      expected: input.expected,
                      postimage: snapshot(authority),
                      error: {
                        name: "SessionActorStaleVersionError",
                        message: "Session actor version changed before command admission",
                      },
                    };
                  }
                  const working = cloneSessionActorMemoryState(before);
                  const admit = (stage: "transaction" | "commit", publication?: unknown) => {
                    authority.authorize(stage, structuredClone(working.hot), publication);
                  };
                  const validateSources = (sources?: SessionSourcePredicate[]) =>
                    validateSessionActorMemorySources(
                      (key) => (key === sessionKey ? working : sessions.get(key)?.state),
                      identity.incarnation,
                      sources,
                      (query) =>
                        selectSessionActorMemoryConversations(
                          {
                            conversations,
                            entries: () =>
                              Array.from(sessions, ([key, record]): [string, typeof working] => [
                                key,
                                key === sessionKey ? working : record.state,
                              ]).values(),
                            get: (key) => (key === sessionKey ? working : sessions.get(key)?.state),
                          },
                          query,
                        ),
                    );
                  const pending = createSessionActorMemoryPending(working, { ...options, admit });
                  const transcript = createSessionActorMemoryTranscript({
                    state: working,
                    ...options,
                    admit,
                    validateSources,
                  });
                  const command = {
                    type: `session.actor.${phase}`,
                    input: { ...input, target },
                    // SAFETY: The public actor command correlates this phase and input.
                  } as SessionActorMutation;
                  authority.authorize("transaction", structuredClone(before.hot));
                  const applied = applySessionActorPhaseWithBackend(command, working.hot, {
                    agentId: options.agentId,
                    writeEntry: (next) => {
                      working.hot.entry = next;
                    },
                    ...transcript,
                    validateSources,
                    mutatePendingInput: (value) => pending.mutate(value),
                    admit,
                  });
                  let changedConversations = conversations;
                  if (!isDeepStrictEqual(before.hot.entry, working.hot.entry)) {
                    changedConversations = cloneSessionActorMemoryConversations(conversations);
                    syncSessionActorMemoryConversations(
                      working,
                      changedConversations,
                      before.hot.entry,
                    );
                  }
                  prepareInstall(working);
                  advanceSessionActorMemoryState(working);
                  if (authority.readCustody?.length) {
                    await prepareSessionStoreCandidatesInWorker({
                      validate: { readCustody: authority.readCustody, candidates: [], sources: [] },
                    });
                  }
                  for (const evidence of authority.workspaceEvidence ?? []) {
                    await validateWorkspaceFilesystemEvidence(evidence);
                  }
                  authority.authorize("commit", structuredClone(working.hot));
                  guards.assertAccepted();
                  current();
                  authority.assertCurrent();
                  const committed = createSessionActorCommittedOutcome({
                    phase,
                    command: input,
                    before: before.hot,
                    after: working.hot,
                    applied,
                  });
                  updateChildKeys(sessionKey, before.hot.entry, working.hot.entry);
                  session.state = working;
                  conversations = changedConversations;
                  try {
                    publishSessionActorMemoryChanges(
                      { ...options, incarnation: identity.incarnation },
                      [{ sessionKey, before: before.hot, after: working.hot }],
                    );
                    observer?.committed(
                      // SAFETY: Shared phase dispatch preserves the command/result correlation.
                      structuredClone(committed) as Extract<
                        SessionActorOutcome<Value>,
                        { kind: "committed" }
                      >,
                    );
                  } catch (error) {
                    committed.failure = errorFacts(error);
                  }
                  // SAFETY: The shared phase kernel returns the result for this exact command.
                  return structuredClone(committed) as SessionActorOutcome<Value>;
                } catch (error) {
                  return {
                    kind: "rolled-back",
                    error: errorFacts(error),
                    ...(error instanceof SessionActorStaleStateError
                      ? ({ reason: "stale-state" } as const)
                      : {}),
                  };
                }
              }),
            async release() {},
          };
        },
      });
      registerMemorySessionActorHandle(actor, owner);
      return actor;
    },
  };
  const readSession = (sessionKey: string, authority: SessionActorAuthority) => {
    assertOpen();
    const record = sessions.get(sessionKey);
    if (!record || record.closed) {
      return undefined;
    }
    const hot = structuredClone(record.state.hot);
    authority.authorize("commit", hot);
    authority.assertCurrent();
    return hot;
  };
  const owner: MemorySessionActorOwner = {
    ...createSessionActorMemoryConversationOwner({
      conversations: () => conversations,
      installConversations: (value) => {
        conversations = value;
      },
      *entries() {
        for (const [key, record] of sessions) {
          yield [key, record.state];
        }
      },
      get: (key) => sessions.get(key)?.state,
      enqueue,
      assertCurrent: assertOpen,
    }),
    ...options,
    identity,
    assertCurrent: assertOpen,
    ...factory,
    readSession,
    captureSessionReadGuard(sessionKey: string) {
      const record = sessions.get(sessionKey);
      return () => {
        assertOpen();
        if (record?.closed) {
          throw new Error("Memory session owner closed");
        }
      };
    },
    readStorage<Key extends keyof SessionActorStorageReads>(
      sessionKey: string,
      query: { type: Key; input: SessionActorStorageReads[Key]["input"] },
      authority: Parameters<SessionActorStorage["readCurrent"]>[1],
    ): SessionActorStorageReads[Key]["output"] | undefined {
      assertOpen();
      const record = sessions.get(sessionKey);
      if (!record || record.closed) {
        return undefined;
      }
      const target = record.state.hot.target;
      return createSessionActorMemoryStorage({
        ...options,
        target,
        sessions,
        current: () => record.state,
        enqueue,
        guards: { target, assertAccepted: assertOpen, assertReadable: assertOpen },
        acquire: (key, lifetime) =>
          factory.acquire(
            { database: identity, sessionKey: key },
            lifetime ?? {
              assertCurrent: assertOpen,
              assertReadable: assertOpen,
            },
          ),
        prepareInstall,
        childKeys,
        updateChildKeys,
        conversations: () => conversations,
        installConversations: (value) => {
          conversations = value;
        },
      }).readCurrent(query, authority);
    },
    readConversations(query: ConversationReadQuery, authority: SessionActorAuthority) {
      assertOpen();
      const rows = selectSessionActorMemoryConversations(
        {
          conversations,
          entries: () =>
            Array.from(sessions, ([key, record]): [string, SessionActorMemoryRecord["state"]] => [
              key,
              record.state,
            ]).values(),
          get(key) {
            readSession(key, authority);
            return sessions.get(key)?.state;
          },
        },
        query,
      );
      authority.assertCurrent();
      return structuredClone(rows);
    },
    readSessionById(
      sessionId: string,
      authority: SessionActorAuthority,
      selection?: { currentOnly?: boolean; orderBy?: "updatedAt" },
    ) {
      assertOpen();
      const requestedId = sessionId.trim();
      const candidates = [...sessions].flatMap(([sessionKey, record]) => {
        if (record.closed) {
          return [];
        }
        const window =
          record.state.hot.entry?.sessionId.trim() === requestedId
            ? record.state
            : selection?.currentOnly
              ? undefined
              : record.state.historicalWindows.get(requestedId);
        return window?.hot.entry ? [{ sessionKey, record, entry: window.hot.entry }] : [];
      });
      candidates.sort((left, right) => {
        const priority =
          selection?.orderBy === "updatedAt"
            ? right.entry.updatedAt - left.entry.updatedAt
            : Number(right.entry.sessionId === sessionId) -
              Number(left.entry.sessionId === sessionId);
        return (
          priority ||
          (left.sessionKey < right.sessionKey ? -1 : left.sessionKey > right.sessionKey ? 1 : 0)
        );
      });
      const selected = candidates[0];
      if (!selected) {
        return undefined;
      }
      authority.authorize("commit", structuredClone(selected.record.state.hot));
      authority.assertCurrent();
      return { sessionKey: selected.sessionKey, entry: structuredClone(selected.entry) };
    },
    listSessions(authority: SessionActorAuthority) {
      return [...sessions.keys()].flatMap((key) => readSession(key, authority) ?? []);
    },
    listChildEntries(parents, authority, projection) {
      assertOpen();
      return [...childKeys(parents)].flatMap((sessionKey) => {
        const entry = readSession(sessionKey, authority)?.entry;
        return entry
          ? [{ sessionKey, entry: attachSessionEntrySnapshots(entry, {}, projection) }]
          : [];
      });
    },
    listSessionEntries(
      authority: SessionActorAuthority,
      projection?: SessionEntryProjection,
      keySelection?: SessionEntryKeySelection,
    ) {
      assertOpen();
      return [...sessions].flatMap(([sessionKey, record]) => {
        if (
          record.closed ||
          !record.state.hot.entry ||
          (keySelection && !matchesSessionEntryKey(sessionKey, keySelection))
        ) {
          return [];
        }
        authority.authorize("commit", structuredClone(record.state.hot));
        authority.assertCurrent();
        return [
          {
            sessionKey,
            entry: structuredClone(
              attachSessionEntrySnapshots({ ...record.state.hot.entry }, {}, projection),
            ),
          },
        ];
      });
    },
    acquireProjectionActor(preferredKey, lifetime) {
      assertOpen();
      const sessionKey = sessions.has(preferredKey) ? preferredKey : sessions.keys().next().value;
      return sessionKey
        ? factory.acquire({ database: identity, sessionKey }, lifetime)
        : Promise.resolve(undefined);
    },
    acquireExisting(
      sessionKey: string,
      lifetime: SessionActorLifetime,
    ): Promise<SessionActor | undefined> {
      assertOpen();
      const record = sessions.get(sessionKey);
      return !record || record.closed
        ? Promise.resolve(undefined)
        : factory.acquire({ database: identity, sessionKey }, lifetime);
    },
    closeSession(sessionKey: string) {
      const session = sessions.get(sessionKey);
      if (session) {
        updateChildKeys(sessionKey, session.state.hot.entry);
        session.closed = true;
      }
      sessions.delete(sessionKey);
      if (session) {
        publishSessionActorMemoryChanges({ ...options, incarnation: identity.incarnation }, [
          { sessionKey, before: session.state.hot, after: undefined },
        ]);
      }
    },
    close() {
      closed = true;
      children.clear();
      sessions.clear();
      conversations = createSessionActorMemoryConversations();
    },
  };
  return owner;
}
