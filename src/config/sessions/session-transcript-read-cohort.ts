import {
  getSqliteDatabaseAdmissionSourceForPath,
  prepareSqliteDatabaseAdmissionAsync,
  readSqliteDatabaseScopedWriteTokenForPath as readWriteToken,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type {
  DatabaseFileIdentity,
  DatabasePathIdentity,
} from "../../infra/sqlite-worker-identity.js";
import { getOpenClawAgentDatabaseIfOpen } from "../../state/openclaw-agent-db.js";
import {
  hasActiveOpenClawAgentWriteReservation,
  runOpenClawAgentPreparedWriteAdmission,
} from "../../state/openclaw-agent-write-admission.js";
import type { SessionTranscriptReadScope } from "./session-accessor.sqlite-contract.js";
import { transcriptOrderKey } from "./session-actor-command.js";
import { SessionEntryChangedDuringReadError } from "./session-entry-read-errors.js";
import { captureSessionEntryNativeMutationWitness } from "./session-entry-read-ordered.js";
import type { PreparedSessionEntryWorkerRead } from "./session-entry-read-runtime.types.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";

export async function readSessionTranscriptCohort<T, R>(
  database: PreparedSessionEntryWorkerRead["database"] & {
    expectedIdentity?: DatabaseFileIdentity;
  },
  scope: Pick<SessionTranscriptReadScope, "sessionId" | "sessionKey">,
  read: () => Promise<T>,
  consume: (value: T) => R,
  assertCurrent: () => void,
  signal: AbortSignal | undefined,
  caller: "history.hydration" | "history.model-context",
  readBeforeWriteSettlement = false,
): Promise<R> {
  const chatKeys = scope.sessionKey ? collectSessionEntryLookupKeys(scope.sessionKey) : [];
  const writeScopes = [...chatKeys, sqliteSessionIdWriteScope(scope.sessionId)];
  const assertActive = () => {
    signal?.throwIfAborted();
    assertCurrent();
  };
  const prepare = async () => {
    const source = getSqliteDatabaseAdmissionSourceForPath(database.path);
    const prepared = await prepareSqliteDatabaseAdmissionAsync({
      location: database.path,
      identity: source && { ...source.identity, canonicalPath: source.canonicalPath },
      expectedIdentity: database.expectedIdentity,
      assertCurrent: assertActive,
    });
    if (!prepared) {
      throw new SessionEntryChangedDuringReadError();
    }
    return prepared;
  };
  const admitted = <V>(run: (identity: DatabasePathIdentity, assertOwner: () => void) => V) =>
    runOpenClawAgentPreparedWriteAdmission(
      async () => ({
        options: database,
        identity: await prepare(),
      }),
      async (_source, identity, assertOwner) => {
        assertActive();
        assertOwner();
        const value = await run(identity, assertOwner);
        assertOwner();
        assertActive();
        return value;
      },
      true,
      {
        signal,
        caller,
        admissionScope: {
          chatKeys: chatKeys.length ? [...chatKeys, transcriptOrderKey(scope.sessionId)] : chatKeys,
        },
      },
    );
  const captureMutationWitness = (identity: DatabasePathIdentity, requireToken = false) => {
    const token = readWriteToken(database.path, writeScopes, identity);
    if (requireToken && token === undefined) {
      throw new SessionEntryChangedDuringReadError();
    }
    const assertNative = captureSessionEntryNativeMutationWitness([database], writeScopes);
    return (currentIdentity: DatabasePathIdentity) => {
      if (readWriteToken(database.path, writeScopes, currentIdentity) !== token) {
        throw new SessionEntryChangedDuringReadError();
      }
      assertNative();
    };
  };
  for (let attempt = 0; ; attempt++) {
    let assertUnchanged: (currentIdentity: DatabasePathIdentity) => void;
    let value: T;
    const writeReserved = hasActiveOpenClawAgentWriteReservation(database);
    if (
      attempt === 0 &&
      !getOpenClawAgentDatabaseIfOpen(database)?.db.isTransaction &&
      (!writeReserved || readBeforeWriteSettlement)
    ) {
      let optimistic:
        | {
            value: T;
            currentIdentity: DatabasePathIdentity;
            assertUnchanged: (id: DatabasePathIdentity) => void;
          }
        | undefined;
      let needsAdmittedValidation = false;
      try {
        assertActive();
        const identity = await prepare();
        assertActive();
        assertUnchanged = captureMutationWitness(identity, writeReserved);
        value = await read();
        assertActive();
        if (writeReserved || hasActiveOpenClawAgentWriteReservation(database)) {
          needsAdmittedValidation = true;
        } else {
          const currentIdentity = await prepare();
          assertActive();
          assertUnchanged(currentIdentity);
          optimistic = { value, currentIdentity, assertUnchanged };
        }
      } catch (error) {
        if (!(error instanceof SessionEntryChangedDuringReadError)) {
          throw error;
        }
        continue;
      }
      if (!needsAdmittedValidation && optimistic) {
        const consumed = consume(optimistic.value);
        assertActive();
        optimistic.assertUnchanged(optimistic.currentIdentity);
        return consumed;
      }
    } else {
      assertUnchanged = await admitted((identity) => {
        assertCurrent();
        return captureMutationWitness(identity);
      });
      value = await read();
    }
    const result = await admitted(async (identity, assertOwner) => {
      signal?.throwIfAborted();
      assertCurrent();
      let current = value;
      let assertSnapshot = assertUnchanged;
      try {
        assertSnapshot(identity);
      } catch (error) {
        if (!(error instanceof SessionEntryChangedDuringReadError)) {
          throw error;
        }
        if (attempt === 0) {
          return { retry: true } as const;
        }
        assertSnapshot = captureMutationWitness(identity);
        current = await read();
        assertOwner();
        assertCurrent();
        assertSnapshot(identity);
      }
      const consumed = consume(current);
      assertCurrent();
      assertSnapshot(identity);
      return { retry: false, value: consumed } as const;
    });
    if (!result.retry) {
      return result.value;
    }
  }
}
