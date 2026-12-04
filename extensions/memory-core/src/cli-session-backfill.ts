import { runWithLocalStateOwner } from "openclaw/plugin-sdk/cli-state-owner";
import type { MemoryCoreRuntimeHost } from "./memory/runtime-host.js";
import type { SessionBackfillExecution } from "./session-backfill-contract.js";
import type { MemorySessionBackfillOptions } from "./session-backfill.js";

export async function runMemorySessionBackfillCli(
  opts: MemorySessionBackfillOptions,
  hostOptions?: MemoryCoreRuntimeHost,
): Promise<void> {
  if (
    opts.rollback &&
    (opts.apply || opts.rem || opts.from || opts.to || opts.archiveFiles?.length)
  ) {
    throw new Error(
      "Memory session-backfill --rollback cannot be combined with input, range, --rem, or --apply options.",
    );
  }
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
    ...(opts.rem || opts.archiveFiles?.length ? { onForeignOwner: "refuse" as const } : {}),
    runLocal: async () => {
      const runtime = await import("./cli.runtime.js");
      await runtime.runMemorySessionBackfill(opts, hostOptions);
      return null;
    },
  });
  if (!reply) {
    return;
  }
  const { printSessionBackfillResult } = await import("./cli-rem.runtime.js");
  printSessionBackfillResult(reply.execution.result, opts);
}
