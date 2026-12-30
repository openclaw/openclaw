import {
  readDaemonRuntimePin,
  readDaemonRuntimePinMigrationPending,
} from "../../daemon/runtime-pin-state.js";
import type { DaemonRuntimePinSnapshot } from "../../daemon/runtime-pin-types.js";
import type { GatewayService, GatewayServiceCommandConfig } from "../../daemon/service-types.js";
import { hasGatewayServiceLauncherOverride } from "../../daemon/service-types.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { projectDaemonServiceForJson } from "./shared.js";

export type CliRuntimeStatus = {
  kind: "node" | "bun" | "unknown";
  execPath: string;
  supported: boolean;
};

export async function inspectCliRuntime(): Promise<CliRuntimeStatus> {
  const { isCurrentRuntimeSupported } = await import("../../infra/runtime-guard.js");
  return {
    kind: process.versions.bun ? "bun" : process.versions.node ? "node" : "unknown",
    execPath: process.execPath,
    supported: await isCurrentRuntimeSupported(),
  };
}

export type ServiceRuntimeIntentStatus =
  | { runtimeIntent: { status: "unknown"; error?: string } }
  | { runtimeIntent: { status: "migrationPending"; nextStep: "run openclaw doctor" } }
  | {
      runtimeIntent: DaemonRuntimePinSnapshot & { status: "known" };
      revision: string;
      definitionMutation: "writable" | "sealed" | "unknown";
      launcherOverridden: boolean;
    };

export async function inspectServiceRuntimeIntent(params: {
  kind: "gateway" | "node";
  service: GatewayService;
  command: GatewayServiceCommandConfig | null;
  env: NodeJS.ProcessEnv;
  serviceEnv: NodeJS.ProcessEnv;
  inspectionKnown: boolean;
}): Promise<ServiceRuntimeIntentStatus> {
  if (!params.inspectionKnown) {
    return { runtimeIntent: { status: "unknown" } };
  }
  try {
    if (readDaemonRuntimePinMigrationPending(params.serviceEnv)) {
      return { runtimeIntent: { status: "migrationPending", nextStep: "run openclaw doctor" } };
    }
    const pin = readDaemonRuntimePin({ kind: params.kind, env: params.serviceEnv }, params.command);
    const capability = await params.service.readDefinitionMutationCapability?.({
      env: params.env,
      environment: params.serviceEnv,
    });
    const { command } = projectDaemonServiceForJson(
      { command: params.command },
      { includeDefinitionPaths: false },
    );
    return {
      runtimeIntent: { status: "known", ...pin },
      revision: sha256Hex(JSON.stringify([command, pin])),
      definitionMutation: capability?.kind ?? "unknown",
      launcherOverridden: hasGatewayServiceLauncherOverride(params.command),
    };
  } catch (error) {
    return { runtimeIntent: { status: "unknown", error: formatErrorMessage(error) } };
  }
}
