import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { NodeWorkerWorkspaceExecResult } from "../../worker/node-workspace-protocol.js";
import type { NodeWorkerWorkspaceTransferInput } from "../../worker/node-workspace-transfer-protocol.js";
import type { WorkerWorkspaceCommand } from "./tunnel-contract.js";

export function createNodeWorkspaceTransferCommand(
  exec: (command: WorkerWorkspaceCommand) => Promise<NodeWorkerWorkspaceExecResult>,
) {
  return async (
    input: NodeWorkerWorkspaceTransferInput,
    failure: string,
    command: Pick<WorkerWorkspaceCommand, "timeoutMs" | "assertCurrent" | "signal"> = {},
  ) => {
    const result = await exec({
      ...command,
      timeoutMs:
        command.timeoutMs ??
        resolveTimeoutMs("gateway.node-workspace-transfer-command", 10 * 60_000),
      argv: ["openclaw-internal-workspace-transfer"],
      transfer: input,
      transportRetry: "never",
    });
    const acknowledgement =
      input.direction === "download" && input.checkpointGitHistory && result.code === 0
        ? JSON.parse(result.stdout).manifestRef
        : result.stdout.trim();
    if (
      result.termination !== "exit" ||
      result.code !== 0 ||
      (input.direction === "download" && acknowledgement !== input.manifestRef)
    ) {
      throw new Error(failure);
    }
    command.assertCurrent?.();
    return result;
  };
}
