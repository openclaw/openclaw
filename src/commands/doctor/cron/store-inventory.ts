import { createCronInspectionReader } from "../../../cron/store/read-only.types.js";
import { executeSqliteQuerySync } from "../../../infra/kysely-sync.js";

export const {
  inspectJobs: inspectCronRowsForDoctor,
  inspectOwnerRows: inspectCronOwnerRowsForDoctor,
} = createCronInspectionReader((db, query) => executeSqliteQuerySync(db, query).rows);
