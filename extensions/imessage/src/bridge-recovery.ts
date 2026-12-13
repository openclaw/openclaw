import { runIMessageCliJsonCommand } from "./cli-output.js";

const BRIDGE_RECOVERY_TIMEOUT_MS = 30_000;
const recoveries = new Map<string, Promise<void>>();

export function recoverIMessageBridge(cliPath: string): Promise<void> {
  const existing = recoveries.get(cliPath);
  if (existing) {
    return existing;
  }

  const recovery = runIMessageCliJsonCommand({
    cliPath,
    args: ["launch"],
    timeoutMs: BRIDGE_RECOVERY_TIMEOUT_MS,
  })
    .then(() => undefined)
    .finally(() => {
      recoveries.delete(cliPath);
    });
  recoveries.set(cliPath, recovery);
  return recovery;
}
