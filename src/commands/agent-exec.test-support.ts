import { prepareAgentExecCommand } from "./agent-exec.js";

export async function agentExecCommand(...args: Parameters<typeof prepareAgentExecCommand>) {
  return (await prepareAgentExecCommand(...args))();
}
