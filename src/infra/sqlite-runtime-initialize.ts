import { initializeSqliteRuntimeCapabilities } from "./bun-sqlite-library.js";
import { requireNodeSqlite } from "./node-sqlite.js";

export async function initializeSqliteRuntime(): Promise<void> {
  requireNodeSqlite();
  await initializeSqliteRuntimeCapabilities();
}
