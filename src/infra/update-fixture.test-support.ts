import "../test-utils/prepare-compiled-subprocesses.js";
import { vi } from "vitest";
import {
  closeDatabaseTestCohorts,
  closeStateDatabaseForTest,
} from "../test-utils/database-cleanup.js";

const databaseClosers = new Set([closeStateDatabaseForTest]);

export async function closeUpdateFixtureDatabases(): Promise<void> {
  await closeDatabaseTestCohorts(databaseClosers);
}

export async function resetUpdateFixtureModules(): Promise<void> {
  await closeUpdateFixtureDatabases();
  vi.resetModules();
  const hostMemory = await import("./host-memory.js");
  vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  const database = await import("../test-utils/database-cleanup.js");
  databaseClosers.add(database.closeStateDatabaseForTest);
}
