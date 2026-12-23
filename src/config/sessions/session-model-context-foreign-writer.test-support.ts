import { parentPort, workerData } from "node:worker_threads";
import type { SessionTranscriptReadScope } from "./session-accessor.sqlite-contract.js";

const input = (workerData ?? JSON.parse(process.argv.at(-1)!)) as {
  scope: SessionTranscriptReadScope;
  seq: number;
  expectedEventJson: string;
  event: object;
};
const { runOpenClawAgentWriteTransaction, closeOpenClawAgentDatabasesAsync } =
  await import("../../state/openclaw-agent-db.js");
const { closeOpenClawStateDatabaseAsync } = await import("../../state/openclaw-state-db.js");
const { drainGlobalSingletonLifecycleState } = await import("../../shared/global-singleton.js");
const { resolveSqliteTranscriptScope, toDatabaseOptions } =
  await import("./session-accessor.sqlite-scope.js");
const { rewriteSqliteTranscriptEventRowsInTransaction } =
  await import("./session-accessor.sqlite-transcript-rewrite.js");
try {
  const resolved = resolveSqliteTranscriptScope(input.scope);
  runOpenClawAgentWriteTransaction(
    (database) =>
      rewriteSqliteTranscriptEventRowsInTransaction(database, resolved, [
        { seq: input.seq, expectedEventJson: input.expectedEventJson, event: input.event },
      ]),
    toDatabaseOptions(resolved),
  );
  if (parentPort) {
    parentPort.postMessage("written", []);
  } else {
    process.stdout.write("written\n");
  }
} finally {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  await drainGlobalSingletonLifecycleState();
  parentPort?.close();
}
