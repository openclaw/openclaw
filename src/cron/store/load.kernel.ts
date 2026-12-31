import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { RETIRED_SKILL_COLLECTION_REVIEW_DECLARATION_PREFIX } from "../system-owned-declaration.js";
import { hasCanonicalCronDeliveryMode } from "./delivery-codec.js";
import {
  deleteCronJobRowInDatabase,
  fingerprintCronJobRows,
  fingerprintCronRuntimeRows,
  loadedCronStoreFromRows,
  loadCronRows,
  upsertCronJobRow,
} from "./row-codec.js";
import {
  loadCronRuntimeAuthorities,
  repairCronRuntimeAuthorityRows,
} from "./runtime-authority-store.js";
import type { CronJobReadRow } from "./schema.js";
import type { LoadedCronStore } from "./types.js";

type CronLoadWriter = {
  write<T>(operation: (db: EngineConnection) => T, operationLabel: string): T;
  committed(): void;
};

function isRetiredCollectionReview(row: CronJobReadRow): boolean {
  const job = safeParseJsonRecord(row.job_json);
  const declarationKey = row.declaration_key ?? job?.declarationKey;
  return (
    row.payload_kind === "skillCollectionReview" ||
    asRecord(job?.payload).kind === "skillCollectionReview" ||
    (typeof declarationKey === "string" &&
      declarationKey.startsWith(RETIRED_SKILL_COLLECTION_REVIEW_DECLARATION_PREFIX))
  );
}

function readGuestJobStillOn(row: CronJobReadRow) {
  const job = row.enabled === 1 ? loadedCronStoreFromRows([row]).store.jobs[0] : undefined;
  return job?.enabled === false && hasCanonicalCronDeliveryMode(job.delivery) ? job : undefined;
}

export function loadCronStoreFromDatabase(
  database: EngineConnection,
  storeKey: string,
  writer?: CronLoadWriter,
): LoadedCronStore {
  let rows = loadCronRows(database, storeKey);
  if (!writer) {
    rows = rows.filter((row) => !isRetiredCollectionReview(row));
  } else if (rows.some((row) => isRetiredCollectionReview(row) || readGuestJobStillOn(row))) {
    writer.write((db) => {
      for (const row of loadCronRows(db, storeKey)) {
        const guestJob = readGuestJobStillOn(row);
        if (isRetiredCollectionReview(row)) {
          deleteCronJobRowInDatabase(db, storeKey, row.job_id);
        } else if (guestJob) {
          upsertCronJobRow(db, storeKey, guestJob, row.sort_order);
        }
      }
    }, "cron.retire-outdated-jobs");
    writer.committed();
    rows = loadCronRows(database, storeKey);
  }
  const loaded = loadedCronStoreFromRows(rows);
  if (rows.length > 0) {
    const authority = loadCronRuntimeAuthorities({
      db: database,
      storeKey,
      jobs: loaded.store.jobs,
    });
    if (writer) {
      repairLoadedCronRuntimeAuthority(writer, {
        storeKey,
        jobIds: authority.repairJobIds,
      });
    }
  }
  return !writer
    ? loaded
    : {
        ...loaded,
        jobsFingerprint: fingerprintCronJobRows(rows),
        runtimeFingerprint: fingerprintCronRuntimeRows(rows),
      };
}

function repairLoadedCronRuntimeAuthority(
  writer: CronLoadWriter,
  params: {
    storeKey: string;
    jobIds: readonly string[];
  },
): void {
  if (params.jobIds.length === 0) {
    return;
  }
  const repaired = writer.write((db) => {
    const rows = loadCronRows(db, params.storeKey, new Set(params.jobIds));
    if (rows.length === 0) {
      return false;
    }
    const loaded = loadedCronStoreFromRows(rows);
    return repairCronRuntimeAuthorityRows({
      db,
      storeKey: params.storeKey,
      jobs: loaded.store.jobs,
      jobIds: params.jobIds,
    });
  }, "cron.runtime-authority-repair");
  if (repaired) {
    writer.committed();
  }
}
