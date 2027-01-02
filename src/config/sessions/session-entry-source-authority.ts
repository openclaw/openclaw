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

type SessionEntrySourceAssertionParams = {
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
};

type PreparedFileAssertionItem = {
  params: SessionEntrySourceAssertionParams;
  locator: ReturnType<typeof captureSessionStoreReadCandidate>;
  candidates: readonly ReturnType<typeof captureSessionStoreReadCandidate>[];
  identityKey: string;
  fields: (keyof SessionEntry)[];
  expected: Partial<SessionEntry> | undefined;
  source: CapturedSessionEntryReadSource;
  env: NodeJS.ProcessEnv;
};

async function prepareFileSourceAssertionGroup(
  source: CapturedSessionEntryReadSource,
  env: NodeJS.ProcessEnv,
  items: readonly PreparedFileAssertionItem[],
): Promise<
  Array<{ ok: true; value: PreparedSessionSourceAuthority } | { ok: false; error: unknown }>
> {
  const results = Array.from<
    { ok: true; value: PreparedSessionSourceAuthority } | { ok: false; error: unknown } | undefined
  >({ length: items.length });
  const database = { agentId: source.agentId, path: source.path, env };
  let retained: ReturnType<typeof retainSessionHistoryWorkerDatabase> | undefined;
  const sharedAdmission = canShareSqliteDatabaseAdmissions();
  let admission: ReturnType<typeof retainSqliteDatabaseAdmissionForPath>;
  const predicates: Array<{
    item: PreparedFileAssertionItem;
    predicate: ReturnType<typeof retainPreparedSessionEntryPredicate>;
    ownedPredicate: boolean;
    revision: ReturnType<ReturnType<typeof retainPreparedSessionEntryPredicate>["captureRevision"]>;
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
    const keysToRead = new Set<string>();
    for (const item of items) {
      const ownedPredicate = !item.params.preparedEntry;
      const predicate =
        item.params.preparedEntry ??
        retainPreparedSessionEntryPredicate({
          databaseIdentity: item.identityKey,
          sessionKey: item.params.scope.sessionKey,
          entry: undefined,
          matches: (_before, current) =>
            (current === undefined) === (item.expected === undefined) &&
            item.fields.every((field) =>
              isDeepStrictEqual(current?.[field], item.expected?.[field]),
            ),
        });
      predicates.push({
        item,
        predicate,
        ownedPredicate,
        revision: predicate.captureRevision(),
      });
      if (ownedPredicate) {
        keysToRead.add(item.params.scope.sessionKey);
      }
    }
    let entryByKey: Map<string, SessionEntry> | undefined;
    let identityValid = true;
    if (keysToRead.size > 0) {
      const readResult = await retained.owner.readExactEntries({
        sessionKeys: [...keysToRead],
        projection: "full",
        includeAuthorization: true,
        env,
      });
      entryByKey = new Map(readResult.entries.map((row) => [row.sessionKey, row.entry] as const));
      identityValid =
        readResult.databaseIdentity?.identity === source.databaseIdentity &&
        readResult.databaseIdentity?.birthtime === source.databaseBirthtime;
    }
    let remaining = 0;
    const ownerRef = retained.owner;
    for (const [index, { item, predicate, ownedPredicate, revision }] of predicates.entries()) {
      let active = true;
      let itemReleased = false;
      let conversations:
        | Awaited<
            ReturnType<NonNullable<SessionEntrySourceAssertionParams["prepareConversations"]>>
          >
        | undefined;
      const releaseItem = () => {
        if (itemReleased) {
          return;
        }
        itemReleased = true;
        active = false;
        if (ownedPredicate) {
          predicate.release();
        }
        if (--remaining === 0) {
          releaseShared();
        }
      };
      const assertCurrent = () => {
        item.params.assertHostCurrent?.();
        ownerRef.assertCurrent();
        conversations?.assertCurrent();
        if (!active || (sharedAdmission && !admission?.isCurrent()) || !predicate.isCurrent()) {
          item.params.refuse();
        }
        if (!sharedAdmission) {
          if (![item.locator, ...item.candidates].every(isSessionStoreReadCandidateCurrent)) {
            item.params.refuse();
          }
          assertExistingDatabaseIdentity(
            source.path,
            `file:${source.databaseIdentity}`,
            source.databaseBirthtime,
          );
        }
      };
      try {
        item.params.assertHostCurrent?.();
        if (![item.locator, ...item.candidates].every(isSessionStoreReadCandidateCurrent)) {
          item.params.refuse();
        }
        if (
          ownedPredicate &&
          (!identityValid ||
            !predicate.acknowledge(entryByKey?.get(item.params.scope.sessionKey), revision))
        ) {
          item.params.refuse();
        }
        assertCurrent();
        conversations = await item.params.prepareConversations?.();
        assertCurrent();
        remaining += 1;
        results[index] = {
          ok: true,
          value: {
            assertCurrent,
            checks: [
              {
                predicate: {
                  source,
                  sessionKey: item.params.scope.sessionKey,
                  fields: item.fields,
                  expected: item.expected,
                  ...(conversations
                    ? { conversationAlternatives: conversations.alternatives }
                    : {}),
                },
                refuse: item.params.refuse,
                acceptConversationMatches: conversations?.acceptMatches,
              },
            ],
            release: releaseItem,
          },
        };
      } catch (error) {
        active = false;
        if (ownedPredicate) {
          predicate.release();
        }
        results[index] = { ok: false, error };
      }
    }
    if (remaining === 0) {
      releaseShared();
    }
  } catch (error) {
    for (const { predicate, ownedPredicate } of predicates) {
      if (ownedPredicate) {
        predicate.release();
      }
    }
    admission?.release();
    if (retained) {
      releasedShared = true;
      try {
        await releaseSessionSourceAuthorities([retained], [error]);
      } catch (cleanupError) {
        return items.map((_, index) => results[index] ?? { ok: false, error: cleanupError });
      }
    }
    return items.map((_, index) => results[index] ?? { ok: false, error });
  }
  return results as Array<
    { ok: true; value: PreparedSessionSourceAuthority } | { ok: false; error: unknown }
  >;
}

function captureFileAssertionInputs(params: SessionEntrySourceAssertionParams) {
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
  return { locator, candidates, identities, fields, expected, env };
}

function resolveCapturedFileAssertionItem(
  params: SessionEntrySourceAssertionParams,
  captured: ReturnType<typeof captureFileAssertionInputs>,
  target: { agentId: string; path?: string },
): PreparedFileAssertionItem {
  if (!target.path) {
    params.refuse();
  }
  let physicalPath: string;
  try {
    physicalPath = assertSessionStoreReadCandidate(target.path, captured.candidates);
  } catch {
    params.refuse();
  }
  const identity = captured.identities.get(physicalPath);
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
    ![captured.locator, ...captured.candidates].every(isSessionStoreReadCandidateCurrent)
  ) {
    params.refuse();
  }
  return {
    params,
    locator: captured.locator,
    candidates: captured.candidates,
    identityKey: identity.key,
    fields: captured.fields,
    expected: captured.expected,
    source,
    env: captured.env,
  };
}

export function captureSessionEntrySourceAssertion(
  params: SessionEntrySourceAssertionParams,
): PreparedSessionSourceAssertion {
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
  const captured = captureFileAssertionInputs(params);
  const scope = { ...params.scope, env: captured.env };
  return Object.assign(() => params.assertCurrent(), {
    async prepareSessionSource(): Promise<PreparedSessionSourceAuthority> {
      params.assertHostCurrent?.();
      if (![captured.locator, ...captured.candidates].every(isSessionStoreReadCandidateCurrent)) {
        params.refuse();
      }
      const target = params.readSource ?? toDatabaseOptions(await prepareSqliteScope(scope));
      const item = resolveCapturedFileAssertionItem(params, captured, target);
      const [outcome] = await prepareFileSourceAssertionGroup(item.source, item.env, [item]);
      if (!outcome!.ok) {
        throw outcome!.error;
      }
      return outcome!.value;
    },
  });
}

type BatchSessionEntrySourceAssertionRequest = Omit<
  SessionEntrySourceAssertionParams,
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
  const groups = new Map<
    string,
    {
      source: CapturedSessionEntryReadSource;
      env: NodeJS.ProcessEnv;
      entries: Array<{ index: number; item: PreparedFileAssertionItem }>;
    }
  >();
  for (const [index, request] of requests.entries()) {
    try {
      const readSource = request.readSource;
      if (
        !readSource ||
        typeof readSource.databaseIdentity !== "string" ||
        captureSessionEntryMetadataRead(request.scope, () => request.assertHostCurrent?.())
      ) {
        fallbackIndexes.push(index);
        continue;
      }
      const captured = captureFileAssertionInputs(request);
      if (![captured.locator, ...captured.candidates].every(isSessionStoreReadCandidateCurrent)) {
        request.refuse();
      }
      const item = resolveCapturedFileAssertionItem(request, captured, readSource);
      const groupKey = `${item.source.agentId}\0${item.source.path}\0${item.source.databaseIdentity}\0${item.source.databaseBirthtime ?? ""}\0${JSON.stringify(item.env)}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = { source: item.source, env: item.env, entries: [] };
        groups.set(groupKey, group);
      }
      group.entries.push({ index, item });
    } catch (error) {
      results[index] = { ok: false, error };
    }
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
      const groupResults = await prepareFileSourceAssertionGroup(
        group.source,
        group.env,
        group.entries.map((entry) => entry.item),
      );
      for (const [offset, entry] of group.entries.entries()) {
        results[entry.index] = groupResults[offset]!;
      }
    }),
  ]);
  return results as Array<
    { ok: true; value: PreparedSessionSourceAuthority } | { ok: false; error: unknown }
  >;
}
