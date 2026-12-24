import { once } from "node:events";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import { withSqliteDatabaseAdmissionExchange } from "../../infra/sqlite-database-admission-context.js";
import { withSqliteDatabaseAdmissionWait } from "../../infra/sqlite-database-admission-wait.js";
import { exchangeSqliteDatabaseAdmissions } from "../../infra/sqlite-worker-database-admission-relay.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-error.js";
import type { SessionTranscriptReadScope } from "./session-accessor.sqlite-contract.js";
import type {
  SessionContextSeedRequest,
  SessionModelContextLimits,
} from "./session-history-read.types.js";
import type { TranscriptEntryAnchor, TranscriptTurnAdmission } from "./transcript-entry-anchor.js";

export type CompactedContextWorkerInput = {
  scope: SessionTranscriptReadScope;
  standalone?: boolean;
  requests: Array<{
    scope?: SessionTranscriptReadScope;
    mode?: "model-context" | "messages" | "seed";
    limits?: SessionModelContextLimits;
    seed?: SessionContextSeedRequest;
    through?: TranscriptEntryAnchor;
    admission?: TranscriptTurnAdmission;
    linkExchange?: "unavailable" | "cancelled";
  }>;
};
export type CompactedContextWorkerResult = Array<{
  json: string;
  error?: string;
  navigationRows: number;
  dependencyChecks: number;
  temporaryActiveGroupSorts: number;
  admittedKeyQueries: number;
  unboundedAdmittedKeyQueries: number;
  rows: number;
}>;

let navigationRows = 0;
let dependencyChecks = 0;
let temporaryActiveGroupSorts = 0;
let admittedKeyQueries = 0;
let unboundedAdmittedKeyQueries = 0;
let rows = 0;
let failingExchange: "unavailable" | "cancelled" | undefined;
let callerCancelled = false;
const input = workerData as CompactedContextWorkerInput & {
  admissionPort: MessagePort;
  navigationPause?: SharedArrayBuffer;
};
let navigationPause = input.navigationPause && new Int32Array(input.navigationPause);
// oxlint-disable-next-line typescript/unbound-method -- Reflect.apply forwards each native database receiver.
DatabaseSync.prototype.prepare = new Proxy(DatabaseSync.prototype.prepare, {
  apply(prepare, database: DatabaseSync, parameters) {
    const query: unknown = parameters[0];
    const dependency = 'json_extract("facts"."dependency_navigation_json",';
    if (typeof query === "string" && query.includes(dependency)) {
      database.function("observe_dependency", (value) => {
        dependencyChecks++;
        return value;
      });
      parameters[0] = query.replaceAll(
        dependency,
        'json_extract(observe_dependency("facts"."dependency_navigation_json"),',
      );
    }
    const statement: StatementSync = Reflect.apply(prepare, database, parameters);
    const groupPlan: StatementSync | undefined =
      typeof query === "string" &&
      query.includes("session_transcript_active_events") &&
      /\bgroup by\b/i.test(query)
        ? Reflect.apply(prepare, database, [`EXPLAIN QUERY PLAN ${query}`])
        : undefined;
    const hasSeqInFilter = typeof query === "string" && /(?:"seq"|\bseq\b)\s+in\s*\(/i.test(query);
    const explain = groupPlan?.all.bind(groupPlan);
    const iterate = statement.iterate.bind(statement);
    statement.iterate = function* (...bindings): ReturnType<typeof iterate> {
      if (bindings.includes("idempotencyKey")) {
        admittedKeyQueries++;
        if (!hasSeqInFilter) {
          unboundedAdmittedKeyQueries++;
        }
      }
      if (explain) {
        const plan: ReturnType<typeof explain> = Reflect.apply(explain, groupPlan, bindings);
        if (plan.some((row) => row.detail === "USE TEMP B-TREE FOR GROUP BY")) {
          temporaryActiveGroupSorts++;
        }
      }
      const iterated: ReturnType<typeof iterate> = Reflect.apply(iterate, statement, bindings);
      for (const row of iterated) {
        if (navigationPause && "model_bytes" in row) {
          // The first navigation row pins the read before the cache samples its page receipts.
          parentPort!.postMessage("navigation-pinned", []);
          if (Atomics.wait(navigationPause, 0, 0, 10_000) === "timed-out") {
            throw new Error("Timed out waiting for the transcript rewrite");
          }
          navigationPause = undefined;
        }
        navigationRows += Number("model_bytes" in row);
        rows += 1;
        yield row;
      }
    };
    return statement;
  },
});
const {
  readSessionTranscriptContextMessages,
  readSessionTranscriptContextSeed,
  readSessionTranscriptModelContext,
} = await import("./session-accessor.sqlite-model-context.js");
const { runWithSessionTranscriptReadFence } = await import("./session-transcript-read-fence.js");
const { closeOpenClawAgentDatabasesAsync } = await import("../../state/openclaw-agent-db.js");
const { closeOpenClawStateDatabaseAsync } = await import("../../state/openclaw-state-db.js");
const { drainGlobalSingletonLifecycleState } = await import("../../shared/global-singleton.js");
async function readRequests() {
  for (const request of input.requests) {
    navigationRows = 0;
    dependencyChecks = 0;
    temporaryActiveGroupSorts = 0;
    admittedKeyQueries = 0;
    unboundedAdmittedKeyQueries = 0;
    rows = 0;
    failingExchange = request.linkExchange;
    callerCancelled = false;
    const scope = request.scope ?? input.scope;
    const read = () =>
      runWithSessionTranscriptReadFence(request.admission, () => {
        if (request.mode === "messages") {
          return readSessionTranscriptContextMessages(scope, (messages, header, version) => ({
            messages: [...messages],
            header,
            version,
          }));
        }
        if (request.mode === "seed") {
          return readSessionTranscriptContextSeed(scope, request.seed!);
        }
        return readSessionTranscriptModelContext(scope, request.through, request.limits);
      });
    let json = "";
    let error: string | undefined;
    try {
      json = JSON.stringify(
        withSqliteDatabaseAdmissionWait(
          {
            assertActive() {
              if (callerCancelled) {
                throw new Error("caller cancelled");
              }
            },
          },
          read,
        ),
      );
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    const continued = once(parentPort!, "message");
    parentPort!.postMessage(
      {
        json,
        error,
        navigationRows,
        dependencyChecks,
        temporaryActiveGroupSorts,
        admittedKeyQueries,
        unboundedAdmittedKeyQueries,
        rows,
      },
      [],
    );
    await continued;
  }
}

try {
  if (input.standalone) {
    await readRequests();
  } else {
    await withSqliteDatabaseAdmissionExchange((records, location, create, observed) => {
      const failing = failingExchange;
      if (failing) {
        failingExchange = undefined;
        callerCancelled = failing === "cancelled";
        throw new SqliteWorkerError("SQLite admission facts exchange failed", "unavailable");
      }
      return exchangeSqliteDatabaseAdmissions(
        input.admissionPort,
        records,
        location,
        create,
        observed,
      );
    }, readRequests);
  }
} finally {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await drainGlobalSingletonLifecycleState();
  input.admissionPort.close();
  parentPort!.close();
}
