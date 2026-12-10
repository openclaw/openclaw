import { expectDefined } from "@openclaw/normalization-core";
import {
  readSessionRuntimeOwnershipAsync,
  SessionRuntimeOwnershipChanged,
} from "../agents/harness/session-runtime-ownership.js";
import {
  readSessionActivitySummary,
  sameSessionActivitySummaryBinding,
} from "../config/sessions/activity-summary.js";
import { readSessionActorRowFacts } from "../config/sessions/session-actor-replica.js";
import { hasSameSessionRowFactsOwner } from "../config/sessions/session-row-facts-owner.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabases } from "../config/sessions/session-transcript-worker-runtime.js";
import { MAX_SESSION_ROW_FACTS_KEYS } from "../config/sessions/session-transcript-worker.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { capturePluginStateReadDependencies } from "../plugin-state/plugin-state-publication.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { captureOpenClawStateReadWorkerContext } from "../state/openclaw-state-worker-context.js";
import { isColdArchivedSessionRow } from "./session-row-projection-archive.js";
import {
  canRetainSessionRowRuntimeOwnership,
  identity,
  isCurrentGeneration,
  isPreparedSessionRowDatabaseFacts,
  type RetainedSessionRowDatabaseFacts,
  type PreparedSessionRowDatabaseFacts,
  type Row,
  type SessionRowStore,
} from "./session-row-projection-record.js";
import { prepareSessionRowSharedFacts } from "./session-row-projection-shared-facts.js";
import { owesSessionRowTranscriptFacts } from "./session-row-transcript-preview.js";

/** Worker read owners retain each physical source through current row-facts installation. */
export async function withSessionRowDatabaseFacts(
  owner: {
    rows: ReadonlyMap<string, Row>;
    stores: ReadonlyMap<string, SessionRowStore>;
    dirty: Set<string>;
    isActive: () => boolean;
    prepareRegistryFacts: () => Promise<void> | undefined;
    cfg: OpenClawConfig;
    env: NodeJS.ProcessEnv;
    selected?: ReadonlySet<string>;
    /** Exact display reads derive transcript facts the durable cache misses. */
    transcript?: boolean;
  },
  consume: {
    refreshPending: (ids: readonly string[]) => boolean;
    accept: (
      ids: readonly string[],
      facts: ReadonlyMap<string, PreparedSessionRowDatabaseFacts>,
    ) => void;
  },
): Promise<void> {
  const ids: string[] = [];
  for (const id of owner.selected ?? owner.dirty) {
    ids.push(id);
    if (ids.length === MAX_SESSION_ROW_FACTS_KEYS) {
      break;
    }
  }
  // New dirty keys append after this batch; finish its accepted rows before another read.
  if (consume.refreshPending(ids)) {
    return;
  }
  const retained = new Map<string, PreparedSessionRowDatabaseFacts>();
  for (const id of ids) {
    const facts = owner.rows.get(id)?.retainedDatabaseFacts;
    if (
      facts &&
      isPreparedSessionRowDatabaseFacts(facts) &&
      canRetainSessionRowRuntimeOwnership(facts) &&
      !(owner.transcript && owesSessionRowTranscriptFacts(facts))
    ) {
      retained.set(id, facts);
    }
  }
  if (retained.size > 0) {
    // Related-row changes retain stored facts but still need current lineage.
    consume.accept([...retained.keys()], retained);
    return;
  }
  const rows = ids.flatMap((id) => owner.rows.get(id) ?? []);
  const rowRevisions = new Map(rows.map((row) => [identity(row), row.databaseFactsRevision]));
  const rowEntries = new Map(rows.map((row) => [identity(row), row.storedEntry]));
  const env = owner.env;
  const shared = captureOpenClawStateReadWorkerContext({
    env,
    path: resolveOpenClawStateSqlitePath(env),
  });
  const groups = new Map<
    string,
    {
      database: {
        agentId: string;
        path: string;
        requestedPaths: string[];
        env: NodeJS.ProcessEnv;
      };
      rows: Row[];
    }
  >();
  const actorFacts = new Map<string, RetainedSessionRowDatabaseFacts>();
  for (const row of rows) {
    const { agentId, storePath } = row.storeTarget;
    const key = JSON.stringify([agentId, storePath]);
    let group = groups.get(key);
    if (!group) {
      const source = expectDefined(owner.stores.get(storePath), "admitted session row store");
      group = {
        database: { agentId, path: source.filename, requestedPaths: [storePath], env },
        rows: [],
      };
      groups.set(key, group);
    }
    // Retained publications keep shared facets but a display read may still owe transcript facts.
    const previous = row.retainedDatabaseFacts;
    if (
      !previous ||
      (readSessionActivitySummary(previous.entry) &&
        previous.activitySummaryCompatible === undefined) ||
      (owner.transcript && owesSessionRowTranscriptFacts(previous))
    ) {
      const facts = readSessionActorRowFacts({
        path: group.database.path,
        sessionKey: row.key,
      });
      if (
        facts &&
        (owner.transcript
          ? !owesSessionRowTranscriptFacts(facts)
          : facts.transcriptHasMessages !== undefined)
      ) {
        actorFacts.set(identity(row), facts);
      } else {
        // Entry-only actor receipts do not cover history. Prepare those required
        // row facts here rather than publishing them later as enrichment.
        group.rows.push(row);
      }
    }
  }
  const readGroups = [...groups.values()].filter((group) => group.rows.length > 0);
  const ownershipReads = new Map<
    string,
    Awaited<ReturnType<typeof capturePluginStateReadDependencies>>
  >();
  try {
    await withSessionHistoryWorkerDatabases(
      readGroups.map(({ database }) => database),
      async (owners) => {
        const facts = new Map<string, RetainedSessionRowDatabaseFacts>(
          rows.flatMap((row) => {
            const previous = row.retainedDatabaseFacts;
            if (!previous) {
              return [];
            }
            const prepared = { ...previous };
            if (
              isPreparedSessionRowDatabaseFacts(previous) &&
              !canRetainSessionRowRuntimeOwnership(previous)
            ) {
              prepared.runtimeOwnership = undefined;
              prepared.runtimeOwnershipDependencies = undefined;
            }
            return [[identity(row), prepared]];
          }),
        );
        for (const [id, row] of actorFacts) {
          facts.set(id, row);
        }
        // Finish each accepted read before releasing any captured database owner on failure.
        for (const [index, group] of readGroups.entries()) {
          const databaseOwner = expectDefined(owners[index], "captured session row database");
          const reply = await databaseOwner.readRowFacts({
            env,
            sessionKeys: [...new Set(group.rows.map((row) => row.key))],
            ...(owner.transcript ? { transcript: true as const } : {}),
          });
          const byKey = new Map(reply.rows.map((row) => [row.sessionKey, row]));
          for (const row of group.rows) {
            const prepared = byKey.get(row.key);
            if (prepared) {
              facts.set(identity(row), { ...prepared });
            }
          }
        }
        const sharedRead = prepareSessionRowSharedFacts({ rows, facts, env, shared });
        if (sharedRead) {
          await sharedRead.accept(await sharedRead.reply);
        }
        for (const row of rows) {
          const prepared = facts.get(identity(row));
          if (prepared && prepared.runtimeOwnership === undefined) {
            try {
              const ownership = await capturePluginStateReadDependencies(() =>
                readSessionRuntimeOwnershipAsync({
                  config: owner.cfg,
                  agentId: row.agentId,
                  sessionKey: row.key,
                  storePath: row.storeTarget.storePath,
                  sessionEntry: prepared.entry,
                  readPreparedPreviousSessionId: () => prepared.entry?.previousSessionId,
                }),
              );
              ownershipReads.set(identity(row), ownership);
              prepared.runtimeOwnership = ownership.value ?? null;
              prepared.runtimeOwnershipDependencies = ownership.dependencies;
            } catch (error) {
              if (!(error instanceof SessionRuntimeOwnershipChanged)) {
                throw error;
              }
              // Descriptive ownership may be absent until this row's next invalidation.
              prepared.runtimeOwnership = null;
              prepared.runtimeOwnershipDependencies = [];
            }
          }
        }
        const preparedFacts = new Map<string, PreparedSessionRowDatabaseFacts>();
        for (const [id, row] of facts) {
          if (isPreparedSessionRowDatabaseFacts(row)) {
            preparedFacts.set(id, row);
          }
        }
        // Registry renewal changes presentation, not the captured SQLite facts.
        // Prepare the current lineage before accepting those facts instead of reading them again.
        await owner.prepareRegistryFacts();
        for (const databaseOwner of owners) {
          databaseOwner.assertCurrent();
        }
        sharedRead?.assertCurrent();
        if (owner.isActive()) {
          const currentIds: string[] = [];
          const republished: string[] = [];
          for (const row of rows) {
            const id = identity(row);
            const live = owner.rows.get(id);
            if (
              !live ||
              !(
                owner.dirty.has(id) ||
                (owner.selected?.has(id) && isColdArchivedSessionRow(live))
              ) ||
              !isCurrentGeneration(row, live) ||
              !(ownershipReads.get(id)?.isCurrent() ?? true)
            ) {
              continue;
            }
            if (live.databaseFactsRevision !== rowRevisions.get(id)) {
              // A publication during the read wins with its committed entry. This request still
              // serves the facets the read derived for the same session and runtime owner, but
              // they are not retained: facets such as the transcript preview may have changed
              // meanwhile, so the next request reads again. Without a published entry
              // (uncertain facts), the row stays dirty for the next read.
              const read = preparedFacts.get(id);
              const entry = live.storedEntry;
              if (
                !read ||
                !entry ||
                entry === rowEntries.get(id) ||
                !hasSameSessionRowFactsOwner(read.entry, entry) ||
                // As at publication: a summary needs the watermark its read prepared.
                (readSessionActivitySummary(entry) &&
                  (!read.activitySummaryWatermark ||
                    !sameSessionActivitySummaryBinding(
                      readSessionActivitySummary(entry),
                      readSessionActivitySummary(read.entry),
                    )))
              ) {
                continue;
              }
              preparedFacts.set(id, { ...read, entry });
              republished.push(id);
            }
            currentIds.push(id);
          }
          consume.accept(currentIds, preparedFacts);
          for (const id of republished) {
            const live = owner.rows.get(id);
            if (live && !live.pendingDatabaseFacts) {
              live.retainedDatabaseFacts = undefined;
              owner.dirty.add(id);
            }
          }
        }
      },
      sessionStoreLane,
    );
  } finally {
    for (const ownership of ownershipReads.values()) {
      ownership.release();
    }
  }
}
