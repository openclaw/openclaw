import { vi } from "vitest";
import { createDeferredCore } from "../../shared/deferred.js";
import type {
  AgentDatabaseExecutionScope,
  OpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution-contract.js";

type ExecutionModule = typeof import("../../state/openclaw-agent-execution.js");

export async function holdEntryPatchReply() {
  const execution = await import("../../state/openclaw-agent-execution.js");
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const wrapped = decorateSessionExecutionCaptures({ ...execution }, (worker) => ({
    execute: async (command, options) => {
      const result = await worker.execute(command, options);
      if (command.type === "session.entry.patch.commit") {
        entered.resolve();
        await release.promise;
      }
      return result;
    },
  }));
  const capture = vi
    .spyOn(execution, "captureOpenClawAgentDatabaseExecutionAsync")
    .mockImplementation(wrapped.captureOpenClawAgentDatabaseExecutionAsync);
  return {
    entered: entered.promise,
    release() {
      capture.mockRestore();
      release.resolve();
    },
  };
}

export function decorateSessionExecutionCaptures(
  actual: ExecutionModule,
  decorateWorker: (worker: AgentDatabaseExecutionScope) => AgentDatabaseExecutionScope,
  release?: (owner: OpenClawAgentDatabaseExecution) => Promise<void>,
): Pick<
  ExecutionModule,
  "captureOpenClawAgentDatabaseExecution" | "captureOpenClawAgentDatabaseExecutionAsync"
> {
  const decorate = <Execution extends OpenClawAgentDatabaseExecution>(
    owner: Execution,
  ): Execution => ({
    ...owner,
    get fileIdentity() {
      return owner.fileIdentity;
    },
    runExisting: (source, operation, options) =>
      owner.runExisting(source, (worker) => operation(decorateWorker(worker)), options),
    ...(release ? { release: () => release(owner) } : {}),
  });
  return {
    captureOpenClawAgentDatabaseExecution: (
      ...args: Parameters<typeof actual.captureOpenClawAgentDatabaseExecution>
    ) => decorate(actual.captureOpenClawAgentDatabaseExecution(...args)),
    captureOpenClawAgentDatabaseExecutionAsync: async (
      ...args: Parameters<typeof actual.captureOpenClawAgentDatabaseExecutionAsync>
    ) => decorate(await actual.captureOpenClawAgentDatabaseExecutionAsync(...args)),
  };
}
