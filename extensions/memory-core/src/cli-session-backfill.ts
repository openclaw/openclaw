import { runWithLocalStateOwner } from "openclaw/plugin-sdk/cli-state-owner";
import type { MemoryCoreRuntimeHost } from "./memory/runtime-host.js";
import {
  assertSessionBackfillRollbackOptions,
  type MemorySessionBackfillOptions,
  type SessionBackfillExecution,
} from "./session-backfill-contract.js";

export async function runMemorySessionBackfillCli(
  opts: MemorySessionBackfillOptions,
  hostOptions?: MemoryCoreRuntimeHost,
): Promise<void> {
  assertSessionBackfillRollbackOptions(opts);
  const operation = opts.rollback ? "rollback" : opts.apply ? "apply" : "preview";
  const reply = await runWithLocalStateOwner<{
    execution: Pick<SessionBackfillExecution, "result">;
  } | null>({
    method: `memory.sessionBackfill.${operation}.owner`,
    params: {
      agentId: opts.agent,
      ...(opts.rollback ? {} : { from: opts.from, to: opts.to, limitDays: opts.limitDays }),
      ...(opts.apply ? { drain: true } : { cliResult: true }),
    },
    target: "memory session backfill",
    databaseEngine: "configured",
    recoveryCommand: "openclaw memory session-backfill --json",
    ...(opts.apply ? { timeoutMs: null } : {}),
    ...(opts.archiveFiles?.length ? { onForeignOwner: "refuse" as const } : {}),
    runLocal: async () => {
      const runtime = await import("./cli.runtime.js");
      await runtime.runMemorySessionBackfill(opts, hostOptions);
      return null;
    },
  });
  if (!reply) {
    return;
  }
  const { printSessionBackfillResult } = await import("./cli-session-backfill.runtime.js");
  printSessionBackfillResult(reply.execution.result, opts);
}
