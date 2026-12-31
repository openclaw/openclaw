import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import {
  commitRequesterTransfer,
  type RequesterInitialTransfer,
} from "./subagent-registry-requester-yield.js";
import { saveSubagentRegistryChangesToSqlite } from "./subagent-registry-state.fixture.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export function createRequesterInitialTransferFixture(
  runs: Map<string, SubagentRunRecord>,
  beforeWrite?: (...runIds: string[]) => void,
  options: { assertCurrent?: () => void } = {},
): RequesterInitialTransfer {
  return async (params) => {
    saveSubagentRegistryChangesToSqlite(runs, [...runs.keys()]);
    await commitRequesterTransfer(
      {
        ...params,
        mutate: (entries) => {
          const retired = params.mutate(entries);
          beforeWrite?.(...entries.map((entry) => entry.runId));
          return retired;
        },
      },
      {
        runs,
        stateContext: captureOpenClawStateWorkerContext(),
        assertCurrent: options.assertCurrent ?? (() => {}),
      },
    );
  };
}
