import { parseSqliteFileGeneration, type SqliteFileGeneration } from "./sqlite-file-generation.js";
import { runSqliteReadOnlyWorkerSync } from "./sqlite-readonly-worker.js";

export function readSqliteFileGenerationSync(pathname: string): SqliteFileGeneration {
  return parseSqliteFileGeneration(
    runSqliteReadOnlyWorkerSync(pathname, undefined, "file-generation"),
  );
}
