import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import { stopChildProcess } from "../../../test/helpers/stop-child-process.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../../state/openclaw-state-db-contract.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../../state/openclaw-state-schema.js";

export function seedAdmissionStateDatabase(db: DatabaseSync, supervisorVersion: string) {
  db.exec(OPENCLAW_STATE_SCHEMA_SQL);
  db.exec(`PRAGMA user_version=${OPENCLAW_STATE_SCHEMA_VERSION}`);
  db.prepare("INSERT INTO schema_meta VALUES ('primary','global',?,NULL,?,1,1)").run(
    OPENCLAW_STATE_SCHEMA_VERSION,
    supervisorVersion,
  );
}

export async function withMacWorkerReadingState(
  filename: string,
  supervisorVersion: string,
  check: (pid: number, closeReader: () => Promise<void>) => Promise<void>,
) {
  mkdirSync(path.dirname(filename), { recursive: true });
  using db = new DatabaseSync(filename);
  db.exec("PRAGMA journal_mode=WAL");
  seedAdmissionStateDatabase(db, supervisorVersion);

  const child = spawn(
    process.execPath,
    [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
     process.title = "openclaw-node-worker";
     const db = new DatabaseSync(process.argv[1], { readOnly: true });
     db.prepare("PRAGMA schema_version").get();
     process.on("message", () => { db.close(); process.send("closed"); });
     process.send("ready");`,
      filename,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const disconnected = new AbortController();
  child.once("disconnect", () => disconnected.abort(new Error("Mac reader fixture disconnected")));
  const nextMessage = () => once(child, "message", { signal: disconnected.signal });
  try {
    expect((await nextMessage())[0]).toBe("ready");
    await check(child.pid!, async () => {
      const closed = nextMessage();
      child.send("close");
      expect((await closed)[0]).toBe("closed");
    });
  } finally {
    await stopChildProcess(child, 5_000);
  }
}
