import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import type { Compilable } from "kysely";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { SqliteWorkerReply } from "../../infra/sqlite-worker-contract.js";
import type { PluginDoctorCronJob } from "../../plugins/doctor-contract-module.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { getInvalidPersistedCronJobReason } from "../persisted-shape.js";
import type { CronRunLogEntry } from "../run-log-types.js";
import type { CronDeliveryStatus, CronRunStatus } from "../types.js";
import type { CronRunRecord } from "./run-history.types.js";
import { getCronStoreKysely } from "./schema.js";
import type { LoadedCronStore } from "./types.js";

export type CronRunHistorySelector = { runId?: string; runAtMs?: number };
export type CronRunHistoryPageQuery = {
  view?: "full" | "summary";
  limit?: number;
  offset?: number;
  agentId?: string;
  runId?: string;
  status?: "all" | CronRunStatus;
  statuses?: CronRunStatus[];
  deliveryStatus?: CronDeliveryStatus;
  deliveryStatuses?: CronDeliveryStatus[];
  sortDir?: "asc" | "desc";
};
export type CronRunHistoryHydratedPage = {
  entries: CronRunLogEntry[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  nextOffset: number | null;
  hasAnyJobRow: boolean;
};
export type CronRunHistoryCandidates = {
  records: CronRunRecord[];
  queryMatches?: string[];
  hydratedPage?: CronRunHistoryHydratedPage;
};
export type CronRunHistoryBinding = {
  binding: string;
  sessionKey: string;
  sessionId: string;
  agentId?: string;
};

export type CronReadOnlyRequest = {
  location: string;
  history?: {
    jobId?: string;
    query?: string;
    jobNameById?: Record<string, string>;
    taskIds?: string[];
    view?: "full" | "summary";
    transcript?: CronRunHistorySelector;
    page?: CronRunHistoryPageQuery;
  };
  storeKey?: string;
  stagingRoot?: string;
  inspect?: "owners" | "schema";
};
type CronInspectionReader = ReturnType<typeof createCronInspectionReader>;
export type CronOwnerInspectionRow = ReturnType<CronInspectionReader["inspectOwnerRows"]>[number];
export type CronReadOnlyResult =
  | {
      ok: true;
      loaded?: LoadedCronStore;
      history?: CronRunRecord[];
      candidates?: CronRunHistoryCandidates;
      binding?: CronRunHistoryBinding;
      inventory?: PluginDoctorCronJob[];
      owners?: CronOwnerInspectionRow[];
    }
  | { ok: false; error: Extract<SqliteWorkerReply, { ok: false }>["error"] };

export function createCronInspectionReader(
  readRows: <Row>(db: EngineConnection, query: Compilable<Row>) => Row[],
) {
  function inspectOwnerRows(db: EngineConnection, storeKey: string) {
    if (!tableExists(db, "cron_jobs")) {
      return [];
    }
    return readRows(
      db,
      getCronStoreKysely(db)
        .selectFrom("cron_jobs")
        .select(["job_id", "agent_id", "job_json", "sort_order"])
        .where("store_key", "=", storeKey)
        .orderBy("sort_order")
        .orderBy("job_id"),
    );
  }

  function inspectJobs(db: EngineConnection): PluginDoctorCronJob[] {
    if (!tableExists(db, "cron_jobs")) {
      return [];
    }
    return readRows(
      db,
      getCronStoreKysely(db)
        .selectFrom("cron_jobs")
        .select(["store_key", "job_id", "declaration_key", "job_json", "state_json", "sort_order"])
        .orderBy("store_key")
        .orderBy("sort_order")
        .orderBy("job_id"),
    ).map((row) => {
      const definition = safeParseJsonRecord(row.job_json) ?? null;
      const state = safeParseJsonRecord(row.state_json);
      const invalidReason = !definition
        ? "invalid-definition-json"
        : definition.id !== row.job_id
          ? "job-id-mismatch"
          : (definition.declarationKey ?? null) !== row.declaration_key
            ? "declaration-key-mismatch"
            : !state
              ? "invalid-state-json"
              : getInvalidPersistedCronJobReason({ ...definition, state });
      const inspected: PluginDoctorCronJob = {
        storeKey: row.store_key,
        id: row.job_id,
        sortOrder: row.sort_order,
        definitionJson: row.job_json,
        definition,
      };
      if (invalidReason) {
        inspected.invalidReason = invalidReason;
      }
      return inspected;
    });
  }

  return { inspectOwnerRows, inspectJobs };
}
