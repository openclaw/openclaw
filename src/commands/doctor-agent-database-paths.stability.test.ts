import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { noteDoctorAgentDatabasePathHealth } from "./doctor-agent-database-paths.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

async function seedPlaceholder(file?: (pathname: string) => void) {
  const root = fs.realpathSync.native(tempDirs.make("openclaw-freeze-placeholder-"));
  const env = { OPENCLAW_STATE_DIR: root } as NodeJS.ProcessEnv;
  openOpenClawAgentDatabase({ agentId: "main", env });
  await closeOpenClawAgentDatabasesAsync();
  const statePath = openOpenClawStateDatabase({ env }).path;
  await closeOpenClawStateDatabaseAsync();
  const pathname = path.join(root, "(multiple).sqlite");
  file?.(pathname);
  const state = new DatabaseSync(statePath);
  state
    .prepare(
      "INSERT INTO agent_databases (agent_id, path, schema_version, last_seen_at, size_bytes) VALUES ('main', ?, 1, 1, NULL)",
    )
    .run(pathname);
  state.close();
  const registered = () => {
    const db = new DatabaseSync(statePath, { readOnly: true });
    try {
      return db
        .prepare("SELECT path FROM agent_databases")
        .all()
        .filter((entry) => String(entry.path).includes("(multiple)")).length;
    } finally {
      db.close();
    }
  };
  return { env, pathname, registered };
}

it("changes nothing without repair consent (holds steady)", async () => {
  const { env, registered } = await seedPlaceholder();
  expect(noteDoctorAgentDatabasePathHealth({ env, shouldRepair: false })).toEqual([]);
  expect(registered()).toBe(1);
});

it("removes a placeholder registration whose file is missing (holds steady)", async () => {
  const { env, registered } = await seedPlaceholder();
  expect(noteDoctorAgentDatabasePathHealth({ env, shouldRepair: true })).toEqual([]);
  expect(registered()).toBe(0);
});

it("deletes an empty placeholder file with its registration (holds steady)", async () => {
  const { env, pathname, registered } = await seedPlaceholder((file) => fs.writeFileSync(file, ""));
  expect(noteDoctorAgentDatabasePathHealth({ env, shouldRepair: true })).toEqual([]);
  expect(fs.existsSync(pathname)).toBe(false);
  expect(registered()).toBe(0);
});

it("keeps a placeholder database that holds user rows and says so (holds steady)", async () => {
  const { env, pathname, registered } = await seedPlaceholder((file) => {
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('mine')");
    db.close();
  });
  expect(noteDoctorAgentDatabasePathHealth({ env, shouldRepair: true })).toEqual([
    expect.stringContaining(`kept ${pathname} for inspection`),
  ]);
  expect(fs.existsSync(pathname)).toBe(true);
  expect(registered()).toBe(0);
});

it("keeps a placeholder file that is not a database (holds steady)", async () => {
  const { env, pathname } = await seedPlaceholder((file) => fs.writeFileSync(file, "junk"));
  expect(noteDoctorAgentDatabasePathHealth({ env, shouldRepair: true })).toHaveLength(1);
  expect(fs.readFileSync(pathname, "utf8")).toBe("junk");
});
