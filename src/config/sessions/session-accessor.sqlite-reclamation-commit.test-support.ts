import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import {
  markSqliteReclamationSettled,
  waitForSqliteReclamationCommit,
} from "./session-accessor.sqlite-reclamation-commit.js";

type CommitFixture = {
  databasePath: string;
  gate: SharedArrayBuffer;
  progress: SharedArrayBuffer;
  holdAfterApproval?: boolean;
  failWait?: boolean;
  outcome?: "rollback" | "exit-before-commit";
};

const port = parentPort;
if (!port) {
  throw new Error("commit fixture requires a Worker parent port");
}
const fixture = workerData as CommitFixture;
const progress = new Int32Array(fixture.progress);
await once(port, "message");
const admitted = once(port, "message");
port.postMessage({ type: "admission-request", operationId: 1 });
await admitted;
const database = openNodeSqliteDatabase(fixture.databasePath);
database.exec("BEGIN IMMEDIATE; UPDATE proof SET value = 2");
try {
  const wait = Atomics.wait;
  try {
    waitForSqliteReclamationCommit(fixture.gate, () => {
      port.postMessage({ type: "commit-request", operationId: 1 });
      if (fixture.failWait) {
        Atomics.wait = () => {
          throw new Error("injected commit wait failure");
        };
      }
    });
  } finally {
    Atomics.wait = wait;
  }
  if (fixture.holdAfterApproval) {
    Atomics.wait(progress, 0, 0, 1_500);
  }
  if (fixture.outcome === "exit-before-commit") {
    process.exit(7);
  }
  if (fixture.outcome === "rollback") {
    throw new Error("injected worker transaction failure");
  }
  database.exec("COMMIT");
} catch (error) {
  if (fixture.failWait) {
    // Let the owner handle the queued message after withdrawal but before rollback.
    Atomics.store(progress, 0, 1);
    Atomics.notify(progress, 0);
    Atomics.wait(progress, 0, 1, 5_000);
  }
  if (database.isTransaction) {
    database.exec("ROLLBACK");
  }
  if (fixture.failWait) {
    throw error;
  }
} finally {
  database.close();
  markSqliteReclamationSettled(fixture.gate);
}
port.postMessage({ type: "reclaimed", operationId: 1, result: true, settled: true });
port.close();
