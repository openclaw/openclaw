import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { runIMessageCliJsonCommand } from "./cli-output.js";

const BRIDGE_RECOVERY_TIMEOUT_MS = 30_000;
const recoveries = new Map<string, Promise<void>>();

export function recoverIMessageBridge(cliPath: string, cfg?: OpenClawConfig): Promise<void> {
  const existing = recoveries.get(cliPath);
  if (existing) {
    return existing;
  }

  const recovery = runIMessageCliJsonCommand({
    cliPath,
    args: ["launch"],
    timeoutMs: resolveTimeoutMs("plugin.imessage.bridge-recovery", BRIDGE_RECOVERY_TIMEOUT_MS, cfg),
  })
    .then(() => undefined)
    .finally(() => {
      recoveries.delete(cliPath);
    });
  recoveries.set(cliPath, recovery);
  return recovery;
}
