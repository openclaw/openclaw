import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { retainOpenClawAgentDatabaseReadCandidates } from "../../state/openclaw-agent-db.js";
import { resolveSqliteAgentId } from "./session-accessor.sqlite-scope.js";
import { captureCanonicalSessionReaderContinuation } from "./session-canonical-key.js";
import type {
  CapturedSessionStoreWorkerRead,
  SessionEntryReadWorkerOwner,
} from "./session-entry-read-runtime.js";
import type { PreparedSessionEntryWorkerRead } from "./session-entry-read-runtime.types.js";
import { prepareSessionEntryReadSource } from "./session-entry-read-source.js";
import {
  withSessionStoreTarget,
  type prepareSessionStoreReaderCandidates,
} from "./session-store-target-runtime.js";
import type { SessionStoreWorkerReader } from "./session-store-worker-reader.types.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";

export {
  readSessionEntriesWithRetainedFacts,
  readSessionEntryWithRetainedFacts,
} from "./session-entry-read-facts.js";
export { withOrderedSessionEntriesInWorker } from "./session-entry-read-ordered.js";

/** Execute one captured read through the canonical physical reader and cleanup owner. */
export async function withCapturedSessionStoreReaderInWorker<T>(
  captured: CapturedSessionStoreWorkerRead<T>,
  read: (source: SessionStoreWorkerReader) => Promise<T>,
): Promise<T> {
  const {
    input,
    env,
    agentId,
    storePath,
    preparedSource,
    readLane,
    backing,
    dataOnly,
    logical,
    onReadError,
    prepareSource,
    capturePhysicalSource,
    inspection,
    privateCopy,
  } = captured;
  let selection: Awaited<ReturnType<typeof prepareSessionStoreReaderCandidates>>;
  try {
    const selected = await captured.selection;
    if (!selected.ok) {
      throw selected.error;
    }
    selection = selected.value;
    preparedSource?.assertCurrent();
    logical?.assertCurrent?.();
  } catch (error) {
    if (!onReadError) {
      throw error;
    }
    return onReadError(error);
  }
  const { candidates, direct, target } = selection;
  const native = backing
    ? retainOpenClawAgentDatabaseReadCandidates(
        candidates.flatMap((candidate) => [
          candidate,
          { ...candidate, path: candidate.physicalPath },
        ]),
        env,
      )
    : undefined;
  const continuations: Array<{
    path: string;
    owner: NonNullable<ReturnType<typeof captureCanonicalSessionReaderContinuation>>;
  }> = [];
  const assertSourcesCurrent = () => {
    logical?.assertCurrent?.();
    if (logical || preparedSource) {
      for (const { owner } of continuations) {
        owner.assertCurrent();
      }
    }
  };
  let assertFinalCurrent: (() => void) | undefined;
  try {
    for (const database of native?.databases ?? []) {
      const owner = captureCanonicalSessionReaderContinuation(database);
      if (owner) {
        continuations.push({
          path: readOpenClawAgentDatabaseIdentity(database).canonicalPath,
          owner,
        });
      }
    }
    const readDatabase = async (
      database: { agentId: string; path: string },
      logicalAgentId: string,
      sourcePath: string,
      route: Pick<
        SessionEntryReadWorkerOwner,
        | "assertCurrent"
        | "onRegistryChange"
        | "refreshBeforeDispatch"
        | "revalidateTarget"
        | "readCustody"
      >,
    ) => {
      const continuation = continuations.find(
        (item) =>
          item.path === database.path &&
          (!logical || item.owner.receipt.agentId === database.agentId),
      )?.owner;
      const preparedDatabase: PreparedSessionEntryWorkerRead["database"] = {
        ...database,
        env: { ...env },
      };
      const source = await prepareSessionEntryReadSource(
        preparedDatabase,
        route.readCustody ?? { sourcePath, candidates },
        { inspection, capturePhysicalSource, prepareSource },
      );
      preparedDatabase.readIdentity = privateCopy ? source.identity : undefined;
      return withSessionHistoryWorkerDatabase(
        {
          ...database,
          requestedPaths: [storePath, sourcePath],
          env,
          prepareRead: source.prepareRead,
          readCustody: [...(input.readCustody ?? []), ...source.readCustody],
          readIdentity: privateCopy ? source.identity : undefined,
          readSourcePath: privateCopy ? sourcePath : undefined,
        },
        async (reader) => {
          const assertCapturedCurrent = () => {
            assertSourcesCurrent();
            reader.assertCurrent();
            continuation?.assertCurrent();
            route.assertCurrent();
            source.assertCurrent();
          };
          if (dataOnly && (logical?.assertCurrent || preparedSource)) {
            assertFinalCurrent = assertCapturedCurrent;
          }
          assertCapturedCurrent();
          if (source.identity?.birthtime !== undefined) {
            await source.prepareRead(undefined);
          }
          const value = await read({
            ...route,
            readCustody: route.readCustody ?? { sourcePath, candidates },
            reader,
            database: preparedDatabase,
            logicalAgentId,
            selectedStore: Object.freeze({ path: sourcePath, physicalPath: database.path }),
            continuation: continuation?.receipt,
            assertCurrent: assertCapturedCurrent,
          });
          if (dataOnly) {
            await route.revalidateTarget?.();
            assertCapturedCurrent();
          }
          return value;
        },
        readLane,
      );
    };
    let result: T;
    if (preparedSource) {
      preparedSource.assertCurrent();
      result = await readDatabase(
        {
          agentId: preparedSource.agentId,
          path: preparedSource.path,
        },
        agentId ?? preparedSource.agentId,
        preparedSource.path,
        { assertCurrent: preparedSource.assertCurrent },
      );
    } else if (direct && target.agentId) {
      resolveSqliteAgentId({ scopedAgentId: agentId, storeAgentId: target.agentId });
      result = await readDatabase(
        { agentId: target.agentId, path: direct.physicalPath },
        agentId ?? target.agentId,
        target.path,
        { assertCurrent: assertSourcesCurrent },
      );
    } else {
      result = await withSessionStoreTarget(
        { agentId, defaultAgentId: input.defaultAgentId, storePath, env, candidates },
        async (selected, owner) =>
          readDatabase(selected.database, selected.logicalAgentId, selected.sourcePath, owner),
        assertSourcesCurrent,
        onReadError &&
          (async (error, assertDiscoveryCurrent) => {
            assertFinalCurrent = assertDiscoveryCurrent;
            assertFinalCurrent();
            const value = await onReadError(error);
            assertFinalCurrent();
            return value;
          }),
        undefined,
        undefined,
        input.pointRead,
      );
    }
    // Only returned data may be refused after cleanup; synchronous consumers can already publish.
    assertFinalCurrent?.();
    return result;
  } finally {
    for (const { owner } of continuations.toReversed()) {
      owner.release();
    }
    native?.release();
  }
}
