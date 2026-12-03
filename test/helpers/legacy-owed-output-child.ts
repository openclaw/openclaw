import { readFileSync } from "node:fs";
import { mutatePendingInput } from "../../src/config/sessions/session-pending-input-operations.kernel.js";
import {
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} from "../../src/state/openclaw-agent-db.js";
const { target, input, crash } = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
runOpenClawAgentWriteTransaction(
  (database) => {
    mutatePendingInput(
      input,
      {
        writeTransaction: (_label, _owner, run) => run(database),
        admit() {},
      },
      () => {},
    );
    if (crash === "before") {
      process.kill(process.pid, "SIGKILL");
    }
  },
  { agentId: target.agentId, path: target.storePath },
  { operationLabel: "test.legacy-output" },
);
if (crash === "after") {
  process.kill(process.pid, "SIGKILL");
}
await closeOpenClawAgentDatabasesAsync();
