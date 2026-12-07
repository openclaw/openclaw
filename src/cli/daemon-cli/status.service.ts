import {
  findServiceOwnershipRefusal,
  sanitizeServiceInspectionError,
} from "../../daemon/service-inspection-error.js";
import { createServiceRuntimeInspectionFailure } from "../../daemon/service-runtime.js";
import type {
  GatewayServiceState,
  ReadGatewayServiceStateArgs,
} from "../../daemon/service-types.js";
import { readGatewayServiceState, resolveGatewayService } from "../../daemon/service.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";

type DaemonServiceState = Pick<
  GatewayServiceState,
  "command" | "env" | "loadState" | "runtime" | "inspectionReason" | "systemdInstallation"
> & { inspectionFailed?: true };

/** Status may report incomplete inspection, but it cannot override an observed owner. */
export async function readDaemonServiceStatus(args: ReadGatewayServiceStateArgs) {
  const service = resolveGatewayService();
  const state: DaemonServiceState = await readGatewayServiceState(service, args).catch(
    (error: unknown): DaemonServiceState => {
      if (hasCommandProcessCleanupError(error)) {
        throw error;
      }
      const refusal = findServiceOwnershipRefusal(error);
      if (refusal) {
        throw refusal;
      }
      // Discovery can require service files that this diagnostic CLI cannot read.
      const runtime = createServiceRuntimeInspectionFailure(sanitizeServiceInspectionError(error));
      return {
        inspectionFailed: true,
        command: null,
        env: args.env ?? process.env,
        loadState: { status: "unknown", detail: "Service installation could not be inspected." },
        runtime,
        inspectionReason: runtime.inspectionReason,
      };
    },
  );
  return { service, state };
}
