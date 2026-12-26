import { afterEach, expect, it, vi } from "vitest";
import * as admission from "../infra/sqlite-worker-operation-admission.js";
import { holdForeignWriter } from "../infra/sqlite-worker-shared-state-admission.test-support.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { sessionStateRecordOperations } from "./session-state-events-record.worker.js";
import { listSessionStateEventsSince } from "./session-state-events.js";
import {
  child,
  cleanupSessionStateTestState,
  createDatabaseOptions,
  eventInput,
} from "./session-state-events.test-support.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupSessionStateTestState();
});

it.each(["released", "revoked", "held", "lost reply"] as const)(
  "records a session event at most once when the writer reports busy (%s)",
  async (outcome) => {
    const options = createDatabaseOptions();
    const database = openOpenClawStateDatabase(options);
    const blocker =
      outcome === "lost reply"
        ? undefined
        : holdForeignWriter(captureOpenClawStateWorkerContext(options));
    const stages: string[] = [];
    const timeouts: (number | undefined)[] = [];
    const lost = Object.assign(new Error("Lost commit reply"), { errcode: 5 });
    vi.spyOn(admission, "requestSqliteWorkerOperationAdmission").mockImplementation(({ stage }) => {
      stages.push(stage);
      if (outcome === "revoked" && stages.length === 2) {
        throw new Error("Session owner changed");
      }
    });
    const record = () =>
      sessionStateRecordOperations["sessionState.record"](
        { events: [eventInput()], now: Date.now() },
        {
          open: () => database,
          stateOptions: () => ({ env: options.env, path: database.path }),
          writeAdmitted: () => {
            throw new Error("Session records supply their own admission");
          },
          write: (operation, transaction) => {
            timeouts.push(transaction?.busyTimeoutMs);
            if (blocker && timeouts.length === 1) {
              try {
                return runOpenClawStateWriteTransaction(
                  operation,
                  { database },
                  { busyTimeoutMs: 0 },
                );
              } finally {
                if (outcome !== "held") {
                  blocker.release();
                }
              }
            }
            const result = runOpenClawStateWriteTransaction(operation, { database }, transaction);
            if (outcome === "lost reply") {
              throw lost;
            }
            return result;
          },
        },
      );
    try {
      if (outcome === "released") {
        const result = record();
        expect(result.rows).toHaveLength(1);
        expect(result.notices).toHaveLength(1);
        expect(timeouts).toEqual([undefined, 500]);
        expect(stages).toEqual(["transaction", "transaction", "commit"]);
      } else if (outcome === "revoked") {
        expect(record).toThrow("Session owner changed");
        expect(timeouts).toEqual([undefined]);
        expect(stages).toEqual(["transaction", "transaction"]);
      } else if (outcome === "held") {
        expect(record).toThrow(expect.objectContaining({ errcode: 5 }));
        expect(timeouts).toEqual([undefined, 500]);
        expect(stages).toEqual(["transaction", "transaction"]);
      } else {
        expect(record).toThrow(lost);
        expect(timeouts).toEqual([undefined]);
        expect(stages).toEqual(["transaction", "commit"]);
      }
    } finally {
      blocker?.close();
    }
    const { events } = await listSessionStateEventsSince(child, "main", 0, 10, options);
    expect(events).toHaveLength(outcome === "released" || outcome === "lost reply" ? 1 : 0);
  },
);
