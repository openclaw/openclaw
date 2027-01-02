import { isDeepStrictEqual } from "node:util";
import {
  canShareSqliteDatabaseAdmissions,
  retainSqliteDatabaseAdmissionForPath,
} from "../../infra/sqlite-database-admission.js";
import { readDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import { onSessionIdentityMutation } from "../../sessions/session-lifecycle-events.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { buildConversationIdentity } from "./conversation-identity.js";
import { captureConversationBindingFacts } from "./conversation-registry.js";
import { captureMemoryExactSessionReader } from "./session-accessor.memory-exact-read.js";
import {
  isSessionIdSelectionPublished,
  retainPreparedSessionEntryPredicate,
} from "./session-accessor.sqlite-entry-cache-publication-state.js";
import { resolveSqliteSessionKey } from "./session-accessor.sqlite-scope-helpers.js";
import type {
  SessionEntryCurrentCheck,
  SessionEntryCurrentFacts,
} from "./session-entry-current.types.js";
import {
  captureSessionEntryReadScope,
  isNativeSessionEntryRead,
} from "./session-entry-read-request.js";
import {
  withSessionEntriesFromStoreInWorker,
  withSessionEntryReadOnlyInWorker,
} from "./session-entry-read-runtime.js";
import { captureSessionEntrySourceAssertion } from "./session-entry-source-authority.js";
import type {
  PreparedSessionSourceAssertion,
  AsyncSessionSourceCheck,
} from "./session-source-authority.js";
import {
  bindExactSessionEntryCheck,
  composeSessionSourceAssertion,
} from "./session-source-authority.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";
import { resolveSessionStorePathForScope } from "./session-store-path.js";
import {
  assertSessionStoreReadCandidate,
  captureSessionStoreReadCandidate,
  isSessionStoreReadCandidateCurrent,
} from "./session-store-read-candidates.js";
import { captureSessionStoreReadCandidates } from "./session-store-target-inventory.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

type ConversationCondition = {
  agentId?: string;
  storePath?: string;
  channel: string;
  accountId: string;
  kind: "channel" | "direct" | "group";
  peerId: string;
  threadId?: string;
  sessionKey: string | null;
};

type SessionEntryCurrentCheckParams = {
  agentId: string;
  storePath?: string;
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  isActive?: () => boolean;
  matchGeneration?: boolean;
  fields?: readonly (keyof SessionEntryCurrentFacts & keyof SessionEntry)[];
  expected?: Partial<SessionEntry>;
  alternatives?: readonly {
    conversations: readonly ConversationCondition[];
    isActive?: () => boolean;
  }[];
  errorMessage?: string;
} & ({ sessionKey: string; sessionId?: string } | { sessionKey?: string; sessionId: string });

async function prepareSessionEntryCurrentCheck(
  inputParams: SessionEntryCurrentCheckParams & { sessionKey: string },
) {
  const params = { ...inputParams };
  const incognito = captureMemoryExactSessionReader(params, () => {
    if (params.isActive?.() === false) {
      throw new Error(params.errorMessage ?? "Session operation is no longer active");
    }
  });
  const storePath =
    incognito?.path ?? params.storePath ?? resolveSessionStorePathForScope(params, params.config);
  const input = {
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    storePath,
    projection: params.fields ? undefined : ("list" as const),
    env: params.env,
  };
  const captured = captureSessionEntryReadScope(input);
  const scope = { ...captured.scope, storePath: captured.scope.storePath ?? storePath };
  const fields = [
    ...new Set([
      ...(params.matchGeneration === false ? [] : (["sessionId", "lifecycleRevision"] as const)),
      ...(params.fields ?? []),
    ]),
  ];
  const expected = params.expected && structuredClone(params.expected);
  const inputCandidates =
    incognito || isNativeSessionEntryRead(scope, captured.agentId)
      ? []
      : captureSessionStoreReadCandidates(scope.storePath);
  const refuse = (): never => {
    throw new Error(
      params.errorMessage ?? "The selected session changed before its operation committed.",
    );
  };
  const assertActive = () => {
    if (params.isActive?.() === false) {
      refuse();
    }
  };
  const alternatives = (params.alternatives ?? [{ conversations: [] }]).map((alternative) => ({
    isActive: alternative.isActive,
    conversations: alternative.conversations.map((condition) => {
      const identity = buildConversationIdentity({
        ...condition,
        deliveryTarget: condition.peerId,
      });
      if (!identity) {
        throw new Error("Session currentness requires a valid conversation address");
      }
      const conversationStorePath = condition.storePath ?? scope.storePath;
      const locator = captureMemoryExactSessionReader({
        agentId: condition.agentId ?? params.agentId,
        storePath: conversationStorePath,
        env: scope.env,
      })
        ? undefined
        : captureSessionStoreReadCandidate(
            resolveUnsuffixedSqliteTargetFromSessionStorePath(conversationStorePath).path,
          );
      return {
        scope: {
          agentId: condition.agentId ?? params.agentId,
          storePath: conversationStorePath,
          env: scope.env,
        },
        locator,
        predicate: { conversationRef: identity.conversationRef, sessionKey: condition.sessionKey },
      };
    }),
  }));
  const entryOnly = alternatives.every((alternative) => alternative.conversations.length === 0);
  let admission: ReturnType<typeof retainSqliteDatabaseAdmissionForPath>;
  let entryPredicate: ReturnType<typeof retainPreparedSessionEntryPredicate> | undefined;
  let predicateRevision = 0;
  const bindings = new Map<string, Awaited<ReturnType<typeof captureConversationBindingFacts>>>();
  const bindingKey = (conversationScope: { agentId: string; storePath: string }) =>
    JSON.stringify([conversationScope.agentId, conversationScope.storePath]);
  return withSessionEntryReadOnlyInWorker(
    scope,
    assertActive,
    async (read, owner) => {
      if (!read.ok) {
        throw read.error;
      }
      const selected = read.value;
      const selectedValues = fields.map((field) => structuredClone(selected?.[field]));
      if (
        expected &&
        (!selected || fields.some((field) => !isDeepStrictEqual(selected[field], expected[field])))
      ) {
        refuse();
      }
      const matchesSelectedEntry = (current: Partial<SessionEntryCurrentFacts> | undefined) =>
        (current === undefined) === (selected === undefined) &&
        fields.every((field, index) => isDeepStrictEqual(current?.[field], selectedValues[index]));
      if (
        entryPredicate &&
        !entryPredicate.acknowledge(structuredClone(selected), predicateRevision)
      ) {
        refuse();
      }
      const readScope = owner.scope ?? scope;
      const target = {
        agentId: readScope.agentId ?? params.agentId,
        sessionKey: resolveSqliteSessionKey(
          readScope.sessionKey,
          readScope.agentId ?? params.agentId,
        ),
        storePath: owner.scope?.storePath ?? scope.storePath,
        env: scope.env,
      };
      const identity = incognito ? undefined : readDatabasePathIdentitySync(target.storePath);
      if (entryOnly && identity?.key.startsWith("file:") && canShareSqliteDatabaseAdmissions()) {
        admission = retainSqliteDatabaseAdmissionForPath(identity.canonicalPath);
        if (!admission) {
          refuse();
        }
      }
      const readSource = identity?.key.startsWith("file:")
        ? {
            agentId: owner.scope?.databaseAgentId ?? params.agentId,
            path: identity.canonicalPath,
            databaseIdentity: identity.key.slice("file:".length),
            databaseBirthtime: identity.birthtime,
          }
        : undefined;
      const groups = new Map<
        string,
        { scope: (typeof alternatives)[number]["conversations"][number]["scope"]; refs: string[] }
      >();
      for (const { conversations } of alternatives) {
        for (const conversation of conversations) {
          const key = bindingKey(conversation.scope);
          const group = groups.get(key) ?? { scope: conversation.scope, refs: [] };
          group.refs.push(conversation.predicate.conversationRef);
          groups.set(key, group);
        }
      }
      for (const [key, group] of groups) {
        bindings.set(key, await captureConversationBindingFacts(group.scope, group.refs));
      }
      const selectedStore = owner.selectedStore;
      let active = true;
      const release = () => {
        active = false;
        admission?.release();
        entryPredicate?.release();
        for (const binding of bindings.values()) {
          binding.release();
        }
      };
      const sourceIsCurrent = () => {
        if (!active) {
          return false;
        }
        if (incognito) {
          incognito.assertCurrent();
          return true;
        }
        if (admission) {
          return admission.isCurrent();
        }
        try {
          if (
            inputCandidates.some((candidate) => !isSessionStoreReadCandidateCurrent(candidate)) ||
            alternatives.some((alternative) =>
              alternative.conversations.some(
                ({ locator }) => locator && !isSessionStoreReadCandidateCurrent(locator),
              ),
            ) ||
            (selectedStore &&
              assertSessionStoreReadCandidate(selectedStore.path, inputCandidates) !==
                selectedStore.physicalPath)
          ) {
            return false;
          }
          const current = readDatabasePathIdentitySync(target.storePath);
          return current.key === identity?.key && current.birthtime === identity?.birthtime;
        } catch {
          return false;
        }
      };
      const check = () => {
        if (params.isActive?.() === false || !sourceIsCurrent()) {
          return false;
        }
        if (fields.length > 0) {
          const currentMatches = entryPredicate
            ? entryPredicate.isCurrent()
            : matchesSelectedEntry(incognito?.read(target.sessionKey));
          if (!currentMatches) {
            return false;
          }
        }
        try {
          return alternatives.some(
            (alternative) =>
              alternative.isActive?.() !== false &&
              alternative.conversations.every(
                ({ scope: conversationScope, predicate }) =>
                  bindings
                    .get(bindingKey(conversationScope))!
                    .currentSessionKey(predicate.conversationRef) === predicate.sessionKey,
              ),
          );
        } catch {
          return false;
        }
      };
      const assertCurrent = () => {
        if (!check()) {
          refuse();
        }
      };
      const assertScopeCurrent = () => {
        assertActive();
        if (!sourceIsCurrent()) {
          refuse();
        }
      };
      const nativeSource =
        incognito ||
        !identity?.key.startsWith("file:") ||
        alternatives.some((alternative) =>
          alternative.conversations.some(
            ({ locator }) => locator?.physicalPath !== identity?.canonicalPath,
          ),
        );
      const samePhysicalOwner =
        !nativeSource &&
        Boolean(readSource) &&
        inputCandidates.every(
          (candidate) =>
            !candidate.scope &&
            candidate.path === candidate.physicalPath &&
            candidate.physicalPath === identity?.canonicalPath,
        ) &&
        (!selectedStore ||
          (selectedStore.path === selectedStore.physicalPath &&
            selectedStore.physicalPath === identity?.canonicalPath)) &&
        alternatives.every(({ conversations }) =>
          conversations.every(({ locator }) => locator?.path === locator?.physicalPath),
        );
      const assertPreparedHostCurrent = () => {
        assertActive();
        if (!active) {
          refuse();
        }
      };
      const source: PreparedSessionSourceAssertion =
        !readSource || nativeSource
          ? Object.assign(assertCurrent, {
              nativeSource: true,
              async prepareSessionSource() {
                return { nativeSource: true, checks: [], assertCurrent };
              },
            })
          : captureSessionEntrySourceAssertion({
              scope: target,
              readSource,
              expected: selected,
              fields,
              preparedEntry: entryPredicate,
              assertCurrent,
              assertHostCurrent: assertScopeCurrent,
              ...(samePhysicalOwner ? { assertPreparedHostCurrent } : {}),
              async prepareConversations() {
                const predicates = alternatives.map((alternative) =>
                  alternative.conversations.map(({ predicate }) => predicate),
                );
                assertCurrent();
                let matches: readonly number[] | undefined;
                const accepted: number[] = [];
                return {
                  alternatives: predicates,
                  acceptMatches: (validated) => {
                    matches = validated;
                    accepted.length = 0;
                    return accepted;
                  },
                  assertCurrent: () => {
                    assertActive();
                    accepted.length = 0;
                    for (const [index, alternative] of alternatives.entries()) {
                      if (
                        (!matches || matches.includes(index)) &&
                        alternative.isActive?.() !== false
                      ) {
                        accepted.push(index);
                      }
                    }
                    if (accepted.length === 0) {
                      refuse();
                    }
                  },
                };
              },
              refuse,
            });
      const preparedSource = Object.assign(source, { assertScopeCurrent });
      const entryCurrent: SessionEntryCurrentCheck | undefined =
        readSource && entryOnly
          ? {
              source: { ...readSource, sessionKey: target.sessionKey },
              assertCurrent(current) {
                assertScopeCurrent();
                if (!matchesSelectedEntry(current)) {
                  refuse();
                }
              },
            }
          : undefined;
      if (entryCurrent && !nativeSource && !params.isActive && !params.alternatives) {
        bindExactSessionEntryCheck(preparedSource, {
          path: entryCurrent.source.path,
          sessionKey: target.sessionKey,
        });
      }
      const isCurrentAsync: AsyncSessionSourceCheck = Object.assign(async () => check(), {
        sessionSource: preparedSource,
      });
      const assertCurrentAsync = async () => {
        if (!(await isCurrentAsync())) {
          refuse();
        }
      };
      owner.assertCurrent();
      return {
        entry: selected,
        isCurrentAsync,
        assertCurrentAsync,
        source: preparedSource,
        entryCurrent,
        release,
      };
    },
    (_database, identity) => {
      if (fields.length === 0 || !identity.key.startsWith("file:")) {
        return;
      }
      entryPredicate?.release();
      entryPredicate = retainPreparedSessionEntryPredicate({
        databaseIdentity: identity.key,
        sessionKey: resolveSqliteSessionKey(scope.sessionKey, captured.agentId ?? params.agentId),
        entry: undefined,
        acquiring: true,
        matches: (before, current) =>
          (before === undefined) === (current === undefined) &&
          fields.every((field) => isDeepStrictEqual(before?.[field], current?.[field])),
      });
      predicateRevision = entryPredicate.captureRevision();
    },
  ).catch((error: unknown) => {
    admission?.release();
    entryPredicate?.release();
    for (const binding of bindings.values()) {
      binding.release();
    }
    throw error;
  });
}

async function prepareSessionIdCurrentCheck(
  params: SessionEntryCurrentCheckParams & {
    sessionId: string;
  },
) {
  const memory = captureMemoryExactSessionReader(params);
  const storePath =
    memory?.path ?? params.storePath ?? resolveSessionStorePathForScope(params, params.config);
  const candidates = memory ? [] : captureSessionStoreReadCandidates(storePath);
  let selectedIdentity: ReturnType<typeof readDatabasePathIdentitySync> | undefined;
  let selectionCurrent = true;
  let active = true;
  let unsubscribe: (() => void) | undefined;
  let keyed: Awaited<ReturnType<typeof prepareSessionEntryCurrentCheck>> | undefined;
  const release = () => {
    active = false;
    unsubscribe?.();
    keyed?.release();
  };
  try {
    const selected = memory
      ? memory.readById(params.sessionId)
      : await withSessionEntriesFromStoreInWorker(
          {
            agentId: params.agentId,
            storePath,
            env: params.env,
            selection: { kind: "session-id", sessionId: params.sessionId },
            projection: "full",
          },
          async ({ result, assertCurrent }) => {
            assertCurrent();
            return result.entries[0];
          },
          false,
          (_database, identity) => {
            selectedIdentity = identity;
            unsubscribe?.();
            unsubscribe = onSessionIdentityMutation((change) => {
              if (
                identity.key.startsWith("file:") &&
                change.databaseIdentity === identity.key.slice("file:".length) &&
                [
                  change.previous.sessionId,
                  change.kind === "delete" ? undefined : change.current.sessionId,
                ].some((id) => id?.trim() === params.sessionId.trim())
              ) {
                selectionCurrent = false;
              }
            });
          },
        );
    if (selected) {
      keyed = await prepareSessionEntryCurrentCheck({
        ...params,
        storePath: memory?.path ?? selectedIdentity?.canonicalPath ?? storePath,
        sessionKey: selected.sessionKey,
      });
    }
    const fields = [
      ...(params.matchGeneration === false ? [] : (["sessionId", "lifecycleRevision"] as const)),
      ...(params.fields ?? []),
    ];
    const refuse = (): never => {
      throw new Error(
        params.errorMessage ?? "The selected session changed before its operation committed.",
      );
    };
    if (
      (params.expected && !selected) ||
      fields.some((field) => !isDeepStrictEqual(selected?.entry[field], keyed?.entry?.[field]))
    ) {
      refuse();
    }
    const isSelectionCurrent = () => {
      if (!active || !selectionCurrent || params.isActive?.() === false) {
        return false;
      }
      if (memory) {
        memory.assertCurrent();
        return memory.readById(params.sessionId)?.sessionKey === selected?.sessionKey;
      }
      try {
        return (
          selectedIdentity !== undefined &&
          isSessionIdSelectionPublished({
            databaseIdentity: selectedIdentity.key,
            sessionId: params.sessionId,
            sessionKey: selected?.sessionKey,
          }) &&
          candidates.every(isSessionStoreReadCandidateCurrent) &&
          isDeepStrictEqual(
            readDatabasePathIdentitySync(selectedIdentity.canonicalPath),
            selectedIdentity,
          )
        );
      } catch {
        return false;
      }
    };
    const assertSelectionCurrent = () => {
      if (!isSelectionCurrent()) {
        refuse();
      }
    };
    const selectionSource = Object.assign(assertSelectionCurrent, {
      nativeSource: Boolean(memory),
      async prepareSessionSource() {
        assertSelectionCurrent();
        return { nativeSource: Boolean(memory), checks: [], assertCurrent: assertSelectionCurrent };
      },
    });
    const source = Object.assign(composeSessionSourceAssertion([selectionSource, keyed?.source]), {
      assertScopeCurrent: () => {
        assertSelectionCurrent();
        keyed?.source.assertScopeCurrent();
      },
    });
    source();
    const entryCurrent = keyed?.entryCurrent;
    const isCurrentAsync: AsyncSessionSourceCheck = Object.assign(
      async () => (!keyed || (await keyed.isCurrentAsync())) && isSelectionCurrent(),
      { sessionSource: source },
    );
    return {
      entry: selected?.entry,
      isCurrentAsync,
      assertCurrentAsync: async () => {
        if (!(await isCurrentAsync())) {
          refuse();
        }
      },
      source,
      entryCurrent: entryCurrent && {
        source: { ...entryCurrent.source, sessionIdLookup: params.sessionId },
        assertCurrent(current: SessionEntryCurrentFacts | undefined) {
          assertSelectionCurrent();
          entryCurrent.assertCurrent(current);
        },
      },
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

export async function captureSessionEntryCurrentCheckAsyncInternal(
  params: SessionEntryCurrentCheckParams,
) {
  const prepared =
    params.sessionId !== undefined
      ? await prepareSessionIdCurrentCheck({ ...params, sessionId: params.sessionId })
      : await prepareSessionEntryCurrentCheck({ ...params, sessionKey: params.sessionKey! });
  return {
    entry: prepared.entry,
    isCurrent: prepared.isCurrentAsync,
    assertCurrent: prepared.assertCurrentAsync,
    source: prepared.source,
    entryCurrent: prepared.entryCurrent,
    release: prepared.release,
  };
}
