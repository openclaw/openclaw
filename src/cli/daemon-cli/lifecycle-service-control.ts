import type { CapturedLaunchAgentStop, GatewayService } from "../../daemon/service-types.js";
import {
  createGatewayLifecycleMutationAudit,
  createServiceLifecycleMutationAudit,
} from "./lifecycle-audit.js";
import { createDaemonActionContext } from "./response.js";
import type { ServiceLifecycleOptions } from "./types.js";

export async function startCapturedLaunchAgent(
  service: GatewayService,
  expectedLaunchdDefinition: string,
  json: boolean,
  beforeMutation: () => void | Promise<void>,
) {
  const { stdout, emit, fail } = createDaemonActionContext({ action: "start", json });
  try {
    await service.start({
      env: process.env,
      expectedLaunchdDefinition,
      stdout,
      beforeMutation,
      onMutation: createGatewayLifecycleMutationAudit({ action: "start" }),
    });
  } catch (error) {
    return fail(`Gateway start failed: ${String(error)}`);
  }
  return emit({ ok: true, result: "started" });
}

export async function stopServiceWithUnloadReceipt(
  {
    serviceNoun,
    service,
    opts,
  }: { serviceNoun: string; service: GatewayService; opts?: ServiceLifecycleOptions },
  stdout: NodeJS.WritableStream,
): Promise<CapturedLaunchAgentStop | undefined> {
  const captured = opts?.expectedLaunchdDefinition !== undefined;
  let receipt: CapturedLaunchAgentStop | undefined;
  await service.stop({
    env: process.env,
    stdout,
    disable: opts?.disable,
    expectedLaunchdDefinition: opts?.expectedLaunchdDefinition,
    ...(captured && {
      onCapturedStop: (observed: CapturedLaunchAgentStop) => {
        receipt = observed;
      },
    }),
    onMutation: createServiceLifecycleMutationAudit({ serviceNoun, action: "stop" }),
  });
  if (captured && receipt === undefined) {
    throw new Error("The captured LaunchAgent did not report whether this stop unloaded it.");
  }
  return receipt;
}
