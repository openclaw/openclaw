import { isDeepStrictEqual } from "node:util";
import {
  canShareSqliteDatabaseAdmissions,
  retainSqliteDatabaseAdmissionForPath,
} from "../../infra/sqlite-database-admission.js";
import { assertExistingDatabaseIdentity } from "../../infra/sqlite-worker-identity.js";
import { retainPreparedSessionEntryPredicate } from "./session-accessor.sqlite-entry-cache-publication-state.js";
import { prepareSqliteScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import {
  captureSessionActorStorageOwner,
  readCapturedSessionActorEntry,
  runWithSessionActorStorage,
  runWithoutSessionActorStorage,
} from "./session-actor-storage-binding.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import {
  releaseSessionSourceAuthorities,
  type PreparedSessionSourceAuthority,
  type PreparedSessionSourceAssertion,
  type SessionSourceConversationPredicate,
} from "./session-source-authority.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";
import {
  assertSessionStoreReadCandidate,
  captureSessionStoreCandidateIdentities,
  captureSessionStoreReadCandidate,
  isSessionStoreReadCandidateCurrent,
} from "./session-store-read-candidates.js";
import { captureSessionStoreReadCandidates } from "./session-store-target-inventory.js";
import { retainSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export function captureSessionEntryMetadataRead(
  scope: {
    agentId?: string;
    sessionKey: string;
    storePath?: string;
    env?: NodeJS.ProcessEnv;
  },
  assertCallerCurrent: () => void,
) {
  const memory = captureSessionActorStorageOwner(scope, {
    assertCurrent: assertCallerCurrent,
    authorize: assertCallerCurrent,
  });
  if (!memory) {
    return undefined;
  }
  const assertCurrent = () => {
    memory.authority.assertCurrent();
    memory.owner?.assertCurrent();
    memory.binding?.actor.assertReadable();
  };
  return {
    assertCurrent,
    storePath: memory.path,
    withStorage<T>(run: () => T): T {
      assertCurrent();
      return memory.binding
        ? runWithSessionActorStorage(memory.binding, run)
        : runWithoutSessionActorStorage(run);
    },
    readCurrent(): SessionEntry | undefined {
      assertCurrent();
      return readCapturedSessionActorEntry(memory, scope.sessionKey);
    },
  };
}

export function captureSessionEntrySourceAssertion(params: {
  scope: { agentId: string; sessionKey: string; storePath: string; env?: NodeJS.ProcessEnv };
  readSource?: CapturedSessionEntryReadSource;
  expected: Partial<SessionEntry> | undefined;
  fields: readonly (keyof SessionEntry)[];
  preparedEntry?: ReturnType<typeof retainPreparedSessionEntryPredicate>;
  assertCurrent: () => void;
  assertHostCurrent?: () => void;
  prepareConversations?: () => Promise<{
    alternatives: readonly (readonly SessionSourceConversationPredicate[])[];
    assertCurrent: () => void;
    acceptMatches: (alternatives: readonly number[]) => number[];
  }>;
  refuse: () => never;
}): PreparedSessionSourceAssertion {
  const incognito = captureSessionEntryMetadataRead(params.scope, () =>
    params.assertHostCurrent?.(),
  );
  if (incognito) {
    if (params.prepareConversations) {
      throw new Error("Incognito conversation predicates require their actor preparation owner");
    }
    const fields = [...params.fields];
    const expected: Partial<SessionEntry> | undefined = params.expected
      ? structuredClone(
          Object.fromEntries(fields.map((field) => [field, params.expected?.[field]])),
        )
      : undefined;
    const assertScopeCurrent = () => incognito.assertCurrent();
    const assertCurrent = () => {
      const current = incognito.readCurrent();
      if (
        (current === undefined) !== (expected === undefined) ||
        fields.some((field) => !isDeepStrictEqual(current?.[field], expected?.[field]))
      ) {
        params.refuse();
      }
      params.assertCurrent();
    };
    return Object.assign(assertCurrent, {
      assertScopeCurrent,
      async prepareSessionSource(): Promise<PreparedSessionSourceAuthority> {
        assertCurrent();
        return {
          assertCurrent,
          checks: [],
        };
      },
    });
  }
  const locator = captureSessionStoreReadCandidate(
    resolveUnsuffixedSqliteTargetFromSessionStorePath(params.scope.storePath).path,
  );
  const candidates = params.readSource
    ? [captureSessionStoreReadCandidate(params.readSource.path)]
    : captureSessionStoreReadCandidates(params.scope.storePath);
  const identities = captureSessionStoreCandidateIdentities(candidates);
  const fields = [...params.fields];
  const expected: Partial<SessionEntry> | undefined = params.expected
    ? structuredClone(Object.fromEntries(fields.map((field) => [field, params.expected?.[field]])))
    : undefined;
  const env = captureSessionTranscriptStorageEnvironment(params.scope.env ?? process.env);
  const scope = { ...params.scope, env };
  return Object.assign(() => params.assertCurrent(), {
    async prepareSessionSource(): Promise<PreparedSessionSourceAuthority> {
      params.assertHostCurrent?.();
      if (![locator, ...candidates].every(isSessionStoreReadCandidateCurrent)) {
        params.refuse();
      }
      const target = params.readSource ?? toDatabaseOptions(await prepareSqliteScope(scope));
      if (!target.path) {
        params.refuse();
      }
      let physicalPath: string;
      try {
        physicalPath = assertSessionStoreReadCandidate(target.path, candidates);
      } catch {
        params.refuse();
      }
      const identity = identities.get(physicalPath);
      if (!identity?.key.startsWith("file:")) {
        params.refuse();
      }
      const source = params.readSource ?? {
        agentId: target.agentId,
        path: physicalPath,
        databaseIdentity: identity.key.slice("file:".length),
        databaseBirthtime: identity.birthtime,
      };
      params.assertHostCurrent?.();
      if (
        typeof source.databaseIdentity !== "string" ||
        source.path !== physicalPath ||
        ![locator, ...candidates].every(isSessionStoreReadCandidateCurrent)
      ) {
        params.refuse();
      }
      assertExistingDatabaseIdentity(
        source.path,
        `file:${source.databaseIdentity}`,
        source.databaseBirthtime,
      );
      const database = { agentId: source.agentId, path: source.path, env };
      const retained = retainSessionHistoryWorkerDatabase(database);
      const predicate =
        params.preparedEntry ??
        retainPreparedSessionEntryPredicate({
          databaseIdentity: identity.key,
          sessionKey: scope.sessionKey,
          entry: undefined,
          matches: (_before, current) =>
            (current === undefined) === (expected === undefined) &&
            fields.every((field) => isDeepStrictEqual(current?.[field], expected?.[field])),
        });
      const revision = predicate.captureRevision();
      const sharedAdmission = canShareSqliteDatabaseAdmissions();
      let admission: ReturnType<typeof retainSqliteDatabaseAdmissionForPath>;
      let active = true;
      let conversations:
        | Awaited<ReturnType<NonNullable<typeof params.prepareConversations>>>
        | undefined;
      const assertCurrent = () => {
        params.assertHostCurrent?.();
        retained.owner.assertCurrent();
        conversations?.assertCurrent();
        if (!active || (sharedAdmission && !admission?.isCurrent()) || !predicate.isCurrent()) {
          params.refuse();
        }
        if (!sharedAdmission) {
          if (![locator, ...candidates].every(isSessionStoreReadCandidateCurrent)) {
            params.refuse();
          }
          assertExistingDatabaseIdentity(
            source.path,
            `file:${source.databaseIdentity}`,
            source.databaseBirthtime,
          );
        }
      };
      try {
        if (sharedAdmission) {
          admission = retainSqliteDatabaseAdmissionForPath(source.path);
        }
        if (!params.preparedEntry) {
          const result = await retained.owner.readExactEntries({
            sessionKeys: [scope.sessionKey],
            projection: "full",
            includeAuthorization: true,
            env,
          });
          const entry = result.entries.find((row) => row.sessionKey === scope.sessionKey)?.entry;
          if (
            result.databaseIdentity?.identity !== source.databaseIdentity ||
            result.databaseIdentity?.birthtime !== source.databaseBirthtime ||
            !predicate.acknowledge(entry, revision)
          ) {
            params.refuse();
          }
        }
        assertCurrent();
        conversations = await params.prepareConversations?.();
        assertCurrent();
        return {
          assertCurrent,
          checks: [
            {
              predicate: {
                source,
                sessionKey: scope.sessionKey,
                fields,
                expected,
                ...(conversations ? { conversationAlternatives: conversations.alternatives } : {}),
              },
              refuse: params.refuse,
              acceptConversationMatches: conversations?.acceptMatches,
            },
          ],
          release: () => {
            active = false;
            admission?.release();
            if (!params.preparedEntry) {
              predicate.release();
            }
            retained.release();
          },
        };
      } catch (error) {
        active = false;
        admission?.release();
        if (!params.preparedEntry) {
          predicate.release();
        }
        await releaseSessionSourceAuthorities([retained], [error]);
        throw error;
      }
    },
  });
}

type BatchSessionEntrySourceAssertionRequest = Omit<
  Parameters<typeof captureSessionEntrySourceAssertion>[0],
  "preparedEntry" | "prepareConversations"
>;

export async function prepareSessionEntrySourceAssertions(
  requests: readonly BatchSessionEntrySourceAssertionRequest[],
): Promise<
  Array<{ ok: true; value: PreparedSessionSourceAuthority } | { ok: false; error: unknown }>
> {
  if (requests.length === 0) {
    return [];
  }
  const results = Array.from<
    { ok: true; value: PreparedSessionSourceAuthority } | { ok: false; error: unknown } | undefined
  >({ length: requests.length });
  const fallbackIndexes: number[] = [];
  type GroupedItem = {
    index: number;
    request: BatchSessionEntrySourceAssertionRequest;
    locator: ReturnType<typeof captureSessionStoreReadCandidate>;
    candidate: ReturnType<typeof captureSessionStoreReadCandidate>;
    identityKey: string;
    fields: (keyof SessionEntry)[];
    expected: Partial<SessionEntry> | undefined;
    env: NodeJS.ProcessEnv;
  };
  const groups = new Map<
    string,
    {
      source: CapturedSessionEntryReadSource;
      env: NodeJS.ProcessEnv;
      items: GroupedItem[];
    }
  >();
  for (const [index, request] of requests.entries()) {
    const readSource = request.readSource;
    if (
      !readSource ||
      typeof readSource.databaseIdentity !== "string" ||
      captureSessionEntryMetadataRead(request.scope, () => request.assertHostCurrent?.())
    ) {
      fallbackIndexes.push(index);
      continue;
    }
    const locator = captureSessionStoreReadCandidate(
      resolveUnsuffixedSqliteTargetFromSessionStorePath(request.scope.storePath).path,
    );
    const candidate = captureSessionStoreReadCandidate(readSource.path);
    const identities = captureSessionStoreCandidateIdentities([candidate]);
    let physicalPath: string | undefined;
    try {
      physicalPath = assertSessionStoreReadCandidate(readSource.path, [candidate]);
    } catch {
      physicalPath = undefined;
    }
    const identity = physicalPath ? identities.get(physicalPath) : undefined;
    if (!physicalPath || readSource.path !== physicalPath || !identity?.key.startsWith("file:")) {
      fallbackIndexes.push(index);
      continue;
    }
    const fields = [...request.fields];
    const expected: Partial<SessionEntry> | undefined = request.expected
      ? structuredClone(
          Object.fromEntries(fields.map((field) => [field, request.expected?.[field]])),
        )
      : undefined;
    const env = captureSessionTranscriptStorageEnvironment(request.scope.env ?? process.env);
    const groupKey = `${readSource.agentId}\0${readSource.path}\0${readSource.databaseIdentity}\0${readSource.databaseBirthtime ?? ""}\0${JSON.stringify(env)}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = { source: readSource, env, items: [] };
      groups.set(groupKey, group);
    }
    group.items.push({
      index,
      request,
      locator,
      candidate,
      identityKey: identity.key,
      fields,
      expected,
      env,
    });
  }
  await Promise.all([
    ...fallbackIndexes.map(async (index) => {
      try {
        results[index] = {
          ok: true,
          value: await captureSessionEntrySourceAssertion(requests[index]!).prepareSessionSource(),
        };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }),
    ...[...groups.values()].map(async (group) => {
      if (group.items.length === 1) {
        const only = group.items[0]!;
        try {
          results[only.index] = {
            ok: true,
            value: await captureSessionEntrySourceAssertion(only.request).prepareSessionSource(),
          };
        } catch (error) {
          results[only.index] = { ok: false, error };
        }
        return;
      }
      const { source, env, items } = group;
      const database = { agentId: source.agentId, path: source.path, env };
      let retained: ReturnType<typeof retainSessionHistoryWorkerDatabase> | undefined;
      const sharedAdmission = canShareSqliteDatabaseAdmissions();
      let admission: ReturnType<typeof retainSqliteDatabaseAdmissionForPath>;
      const predicates: Array<{
        item: GroupedItem;
        predicate: ReturnType<typeof retainPreparedSessionEntryPredicate>;
        revision: ReturnType<
          ReturnType<typeof retainPreparedSessionEntryPredicate>["captureRevision"]
        >;
      }> = [];
      let releasedShared = false;
      const releaseShared = () => {
        if (releasedShared) {
          return;
        }
        releasedShared = true;
        admission?.release();
        retained?.release();
      };
      try {
        assertExistingDatabaseIdentity(
          source.path,
          `file:${source.databaseIdentity}`,
          source.databaseBirthtime,
        );
        retained = retainSessionHistoryWorkerDatabase(database);
        if (sharedAdmission) {
          admission = retainSqliteDatabaseAdmissionForPath(source.path);
        }
        const sessionKeys = new Set<string>();
        for (const item of items) {
          const predicate = retainPreparedSessionEntryPredicate({
            databaseIdentity: item.identityKey,
            sessionKey: item.request.scope.sessionKey,
            entry: undefined,
            matches: (_before, current) =>
              (current === undefined) === (item.expected === undefined) &&
              item.fields.every((field) =>
                isDeepStrictEqual(current?.[field], item.expected?.[field]),
              ),
          });
          predicates.push({ item, predicate, revision: predicate.captureRevision() });
          sessionKeys.add(item.request.scope.sessionKey);
        }
        const readResult = await retained.owner.readExactEntries({
          sessionKeys: [...sessionKeys],
          projection: "full",
          includeAuthorization: true,
          env,
        });
        const entryByKey = new Map(
          readResult.entries.map((row) => [row.sessionKey, row.entry] as const),
        );
        const identityValid =
          readResult.databaseIdentity?.identity === source.databaseIdentity &&
          readResult.databaseIdentity?.birthtime === source.databaseBirthtime;
        let remaining = 0;
        const ownerRef = retained.owner;
        for (const { item, predicate, revision } of predicates) {
          let active = true;
          let itemReleased = false;
          const releaseItem = () => {
            if (itemReleased) {
              return;
            }
            itemReleased = true;
            active = false;
            predicate.release();
            if (--remaining === 0) {
              releaseShared();
            }
          };
          const assertCurrent = () => {
            item.request.assertHostCurrent?.();
            ownerRef.assertCurrent();
            if (!active || (sharedAdmission && !admission?.isCurrent()) || !predicate.isCurrent()) {
              item.request.refuse();
            }
            if (!sharedAdmission) {
              if (![item.locator, item.candidate].every(isSessionStoreReadCandidateCurrent)) {
                item.request.refuse();
              }
              assertExistingDatabaseIdentity(
                source.path,
                `file:${source.databaseIdentity}`,
                source.databaseBirthtime,
              );
            }
          };
          try {
            item.request.assertHostCurrent?.();
            if (
              ![item.locator, item.candidate].every(isSessionStoreReadCandidateCurrent) ||
              !identityValid ||
              !predicate.acknowledge(entryByKey.get(item.request.scope.sessionKey), revision)
            ) {
              item.request.refuse();
            }
            assertCurrent();
            remaining += 1;
            results[item.index] = {
              ok: true,
              value: {
                assertCurrent,
                checks: [
                  {
                    predicate: {
                      source,
                      sessionKey: item.request.scope.sessionKey,
                      fields: item.fields,
                      expected: item.expected,
                    },
                    refuse: item.request.refuse,
                  },
                ],
                release: releaseItem,
              },
            };
          } catch (error) {
            active = false;
            predicate.release();
            results[item.index] = { ok: false, error };
          }
        }
        if (remaining === 0) {
          releaseShared();
        }
      } catch (error) {
        for (const { predicate } of predicates) {
          predicate.release();
        }
        admission?.release();
        if (retained) {
          releasedShared = true;
          try {
            await releaseSessionSourceAuthorities([retained], [error]);
          } catch (cleanupError) {
            for (const item of items) {
              results[item.index] ??= { ok: false, error: cleanupError };
            }
            return;
          }
        }
        for (const item of items) {
          results[item.index] ??= { ok: false, error };
        }
      }
    }),
  ]);
  return results as Array<
    { ok: true; value: PreparedSessionSourceAuthority } | { ok: false; error: unknown }
  >;
}
