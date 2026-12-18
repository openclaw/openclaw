import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import { runManagedStateTransaction } from "../../state/openclaw-state-db-transaction.js";
import { createStateLeaseRenewalScheduler } from "../../state/openclaw-state-lease-renewal.worker.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import {
  installSqliteDatabaseAdmissions,
  readSqliteDatabaseWriteTokenForPath,
  withSqliteDatabaseWriteScope,
  type SqliteDatabaseAdmissions,
} from "../sqlite-database-admission.js";
import {
  runSqliteDeferredTransactionSync,
  runSqliteSingleStatementSync,
  runSqliteWorkerTransactionSync,
} from "../sqlite-transaction.js";
import {
  deferSqliteWorkerCommitReceipt,
  withSqliteWorkerOperationAdmission,
} from "../sqlite-worker-operation-admission.js";
import { settleSqliteWorkerOperationContext } from "../sqlite-worker-operation-settlement.js";
import { PostgresSyncConnection } from "./connection.js";

export type PostgresLockWorkerInput = Record<
  "connection" | "schema" | "storeId" | "path" | "id",
  string
> & {
  gates: SharedArrayBuffer;
  admissions: SqliteDatabaseAdmissions;
  mode:
    | "single"
    | "worker"
    | "deferred"
    | "concurrent"
    | "increment"
    | "renewal"
    | "managed"
    | "maintenance"
    | "receipt"
    | "raw";
  receiptScope?: string;
  rollback?: "statement" | "commit";
  lockTimeoutMs?: number;
  renewals?: Array<{ scope: string; key: string; owner: string; leaseMs: number }>;
  holdStatement?: boolean;
  holdAdmission?: boolean;
  holdRead?: boolean;
};
const input: PostgresLockWorkerInput = workerData;
if (!parentPort) {
  throw new Error("PostgreSQL lock fixture requires a worker");
}
const port = parentPort;
const gates = new Int32Array(input.gates);
const held = [true, input.holdAdmission, input.holdStatement, input.holdRead];
function wait(index: number) {
  while (held[index] && Atomics.load(gates, index) === 0) {
    Atomics.wait(gates, index, 0);
  }
}
const token = () => readSqliteDatabaseWriteTokenForPath(input.path);
const post = (event: string, fields: object = {}) => port.postMessage({ event, ...fields });

try {
  const receiptPort =
    input.mode === "receipt"
      ? await new Promise<MessagePort>((resolve) => {
          port.once("message", (message: { receiptPort: MessagePort }) =>
            resolve(message.receiptPort),
          );
        })
      : undefined;
  installSqliteDatabaseAdmissions(input.admissions);
  using anchor = openNodeSqliteDatabase(input.path);
  const db = new PostgresSyncConnection(input.connection, input.schema, anchor, input.storeId);
  try {
    if (input.lockTimeoutMs !== undefined) {
      db.exec(`SET lock_timeout = '${input.lockTimeoutMs}ms'`);
    }
    post("ready");
    wait(0);
    const before = token();
    const statement = () => {
      post("statement");
      wait(2);
      if (input.mode === "deferred") {
        const value = Number(db.prepare("SELECT value FROM counter").get()!.value);
        post("read", { value });
        wait(3);
        return db.prepare("UPDATE counter SET value = ?").run(value + 1);
      }
      if (input.mode === "increment") {
        return db.prepare("UPDATE counter SET value = value + 1").run();
      }
      return db.prepare("INSERT INTO events (id) VALUES (?)").run(input.id);
    };
    if (input.mode === "renewal") {
      const scheduler = createStateLeaseRenewalScheduler(() => db);
      const renewals = input.renewals ?? [
        { scope: "test", key: input.id, owner: "held", leaseMs: 300_000 },
      ];
      const now = Date.now();
      let batchExecutions = 0;
      const outcomes = await Promise.all(
        renewals.map(
          ({ scope, key, owner, leaseMs }) =>
            new Promise<number | undefined>((resolve, reject) => {
              let active = true;
              const timeout = setTimeout(() => {
                active = false;
                reject(new Error("Lease renewal did not settle"));
              }, 10_000);
              scheduler.schedule(
                {
                  identity: { scope, key, owner },
                  leaseMs,
                  intervalMs: 0,
                  isActive: () => active,
                  execute(operation) {
                    batchExecutions += 1;
                    return operation();
                  },
                  complete(result) {
                    active = false;
                    clearTimeout(timeout);
                    if ("error" in result) {
                      reject(
                        result.error instanceof Error
                          ? result.error
                          : new Error("Lease renewal failed"),
                      );
                    } else {
                      resolve(result.expiresAt);
                    }
                  },
                },
                now + leaseMs,
              );
            }),
        ),
      );
      post("done", { before, after: token(), value: outcomes[0], outcomes, batchExecutions });
    } else if (input.mode === "receipt") {
      const receiptScope = input.receiptScope;
      if (!receiptPort || !receiptScope) {
        throw new Error("Receipt fixture requires its native admission and write scope");
      }
      const owner = { port: receiptPort };
      const rollback = new Error("Roll back held writer");
      try {
        try {
          withSqliteWorkerOperationAdmission(owner, () =>
            db.runTransaction(
              () => {
                withSqliteDatabaseWriteScope(db, [receiptScope], () => {
                  db.prepare("INSERT INTO events (id) VALUES (?)").run(input.id);
                  if (input.rollback === "commit") {
                    db.prepare("INSERT INTO events (id) VALUES (?)").run(input.id);
                  }
                });
                deferSqliteWorkerCommitReceipt(db, { id: input.id });
                post("read");
                wait(2);
                if (input.rollback === "statement") {
                  throw rollback;
                }
              },
              { concurrent: true },
            ),
          );
          if (input.rollback) {
            throw new Error(`Expected ${input.rollback} rollback to reject`);
          }
        } catch (error) {
          const expectedStatementFailure = input.rollback === "statement" && error === rollback;
          const expectedCommitFailure =
            input.rollback === "commit" &&
            error instanceof Error &&
            "errcode" in error &&
            error.errcode === 2067;
          if (!expectedStatementFailure && !expectedCommitFailure) {
            throw error;
          }
        }
        if (!db.isOpen || db.isTransaction) {
          throw new Error("Receipt fixture requires an idle connection before recovery");
        }
        const recovered = db.prepare("SELECT 1 AS value").get();
        if (recovered?.value !== 1 || !db.isOpen || db.isTransaction) {
          throw new Error("Receipt fixture requires a usable idle connection after transaction");
        }
        post("transaction");
        wait(3);
        settleSqliteWorkerOperationContext(owner, "completed");
      } finally {
        receiptPort.close();
      }
    } else if (input.mode === "raw") {
      statement();
    } else if (input.mode === "single") {
      runSqliteSingleStatementSync(db, statement);
    } else if (input.mode === "maintenance") {
      db.runTransaction(statement, { maintenance: true, concurrent: true });
    } else if (
      input.mode === "concurrent" ||
      input.mode === "increment" ||
      input.mode === "managed"
    ) {
      runManagedStateTransaction(db, statement, {
        singleStatement: input.mode === "managed" ? true : "concurrent",
      });
    } else if (input.mode === "deferred") {
      post("admission");
      runSqliteDeferredTransactionSync(db, statement);
    } else {
      runSqliteWorkerTransactionSync(
        {
          database: db,
          databasePath: input.path,
          admit(stage) {
            if (stage === "transaction") {
              post("admission");
              wait(1);
            }
          },
        },
        statement,
      );
    }
    if (input.mode !== "renewal") {
      post("done", { before, after: token() });
    }
  } finally {
    db.close();
  }
} catch (error) {
  post("done", { error: error instanceof Error ? error.message : String(error) });
} finally {
  port.close();
}
