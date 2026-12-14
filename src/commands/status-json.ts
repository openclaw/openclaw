import type { RuntimeEnv } from "../runtime.js";
import { runStatusJsonCommand } from "./status-json-command.ts";
import { createStatusGatewayProbeBudget } from "./status.gateway-probe-budget.js";

export async function statusJsonCommand(
  opts: Omit<Parameters<typeof runStatusJsonCommand>[0]["opts"], "gatewayProbeDeadlineMs">,
  runtime: RuntimeEnv,
) {
  await runStatusJsonCommand({
    opts: { ...opts, ...createStatusGatewayProbeBudget(opts.timeoutMs) },
    runtime,
  });
}
