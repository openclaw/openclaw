import { normalizeAgentId } from "../../routing/session-key.js";
import { assertAgentDatabaseAdmitted } from "../../state/agent-database-admission.js";
import type { SessionEntrySummary } from "./session-accessor.types.js";
import { readSessionEntryPages } from "./session-entry-read-pages.js";
import { withSessionStoreReaderInWorker } from "./session-entry-read-runtime.js";
import type { SessionStoreWorkerReadScope } from "./session-entry-read-runtime.types.js";
import { sessionStoreLane } from "./session-transcript-worker-resources.js";

/** Keep the physical reader owner through a registry maintenance consumer and its commit guard. */
export function withSessionRegistryEntriesInWorker(
  input: SessionStoreWorkerReadScope,
  consume: (entries: SessionEntrySummary[], assertCurrent: () => void) => Promise<void>,
): Promise<void> {
  assertAgentDatabaseAdmitted(input.agentId, { env: input.env });
  return withSessionStoreReaderInWorker(
    input,
    async (source) => {
      const { database, assertCurrent: assertReaderCurrent } = source;
      const assertCurrent = () => {
        assertAgentDatabaseAdmitted(input.agentId, { env: database.env });
        assertAgentDatabaseAdmitted(database.agentId, { env: database.env });
        assertReaderCurrent();
      };
      for await (const { entries } of readSessionEntryPages(
        { ...source, assertCurrent },
        {
          agentId: database.agentId,
          storePath: database.path,
          env: database.env,
          cronRetention: { limit: 32 },
        },
      )) {
        if (entries.length > 0) {
          await consume(entries, assertCurrent);
        }
      }
    },
    { lane: sessionStoreLane },
  );
}

/** Return owned full entries only for expired cron runs; live deletion guards stay on the host. */
export async function readExpiredCronRunEntriesInWorker(
  input: SessionStoreWorkerReadScope & { updatedBefore: number },
) {
  const expiredCronRuns = {
    agentId: normalizeAgentId(input.agentId),
    updatedBefore: input.updatedBefore,
  };
  assertAgentDatabaseAdmitted(expiredCronRuns.agentId, { env: input.env });
  return withSessionStoreReaderInWorker(
    input,
    async (source) => {
      const { database } = source;
      const entries: SessionEntrySummary[] = [];
      let nextCronRunUpdatedAt: number | null = null;
      for await (const page of readSessionEntryPages(source, {
        agentId: database.agentId,
        storePath: database.path,
        env: database.env,
        expiredCronRuns,
      })) {
        for (const entry of page.entries) {
          entries.push(entry);
        }
        if (page.nextCronRunUpdatedAt != null) {
          nextCronRunUpdatedAt = Math.min(
            nextCronRunUpdatedAt ?? page.nextCronRunUpdatedAt,
            page.nextCronRunUpdatedAt,
          );
        }
      }
      return { entries, nextCronRunUpdatedAt };
    },
    { lane: sessionStoreLane, dataOnly: true },
  );
}
