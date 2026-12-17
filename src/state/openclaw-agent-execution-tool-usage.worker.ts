import type { EngineConnection } from "../infra/sql-connection.js";
import type { AgentWorkerOperationContext } from "./openclaw-agent-operation-context.js";
import type { WorkerOperationHandlers } from "./worker-operation-registry.js";

type Handlers = WorkerOperationHandlers<AgentWorkerOperationContext>;

function committedToolUsage<Input, Result>(
  label: string,
  write: (db: EngineConnection, input: Input) => Result,
  owner = "Tool usage",
) {
  return (input: Input, { writeTransaction, admit }: AgentWorkerOperationContext) =>
    writeTransaction(label, owner, ({ db }) => {
      const result = write(db, input);
      admit("commit");
      return result;
    });
}

export async function loadAgentToolUsageOperations() {
  const kernel = await import("../config/sessions/tool-usage.kernel.js");
  return {
    "toolUsage.prune": committedToolUsage(
      "tool-usage.prune",
      (db, input: { now: number }) => kernel.pruneAgentToolUsageInDatabase(db, input.now),
      "Tool usage retention",
    ),
    "toolUsage.flush": committedToolUsage("tool-usage.flush", kernel.flushAgentToolUsageInDatabase),
    "toolUsage.firstSeen": committedToolUsage(
      "tool-usage.first-seen",
      kernel.recordAgentToolFirstSeenInDatabase,
    ),
    "toolUsage.reset": committedToolUsage("tool-usage.reset", (db, input: { now: number }) =>
      kernel.resetAgentToolUsageInDatabase(db, input.now),
    ),
    "toolUsage.import": committedToolUsage(
      "tool-usage.import",
      kernel.commitAgentToolUsageImportInDatabase,
    ),
  } satisfies Handlers;
}
