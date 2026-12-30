import { retryBusyWorkerBegin } from "../../infra/sqlite-worker-admission-retry.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import type { WorkerOperationHandlers } from "../../state/worker-operation-registry.js";
import {
  readSkillUsageInDatabase,
  recordSkillUsageInDatabase,
  type PreparedSkillUsage,
} from "./skill-usage.kernel.js";

export const skillUsageOperations = {
  "skills.usage.read": (input: { skillFiles: readonly string[] }, { open }) =>
    readSkillUsageInDatabase(open(), input.skillFiles),
  "skills.usage.record": (input: PreparedSkillUsage, { open, stateOptions }) => {
    const database = open();
    const options = { database, ...stateOptions() };
    return retryBusyWorkerBegin(
      database,
      (current) => recordSkillUsageInDatabase(current, input),
      (operation, busyTimeoutMs) =>
        runOpenClawStateWriteTransaction(operation, options, { busyTimeoutMs }),
    );
  },
} satisfies WorkerOperationHandlers;
