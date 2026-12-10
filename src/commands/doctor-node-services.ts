import { isDeepStrictEqual } from "node:util";
import { note } from "../../packages/terminal-core/src/note.js";
import { isDefaultInstallIdentity, resolveIsNixMode } from "../config/paths.js";
import { resolveNodeServiceIdentityEnvironment } from "../daemon/constants.js";
import { resolveNodeService } from "../daemon/node-service.js";
import { resolveNodeServiceEntrypoint } from "../daemon/program-args.js";
import { resolveRuntimeScriptPosition } from "../daemon/runtime-binary.js";
import {
  readDaemonRuntimePin,
  withDaemonRuntimePinMigration,
} from "../daemon/runtime-pin-state.js";
import type { ServiceDefinitionDrift } from "../daemon/service-audit-types.js";
import { mergeGatewayServiceEnv } from "../daemon/service-env-merge.js";
import {
  assertServiceDefinitionWritable,
  hasGatewayServiceLauncherOverride,
  resolveManagedGatewayServiceCommand,
} from "../daemon/service-types.js";
import { GatewayServiceAuthorityError } from "../daemon/service-update-authority.js";
import { formatInstallOwnerMessage, readInstallOwner } from "../infra/install-owner.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import type { RuntimeEnv } from "../runtime.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";
import type { DoctorPrompter } from "./doctor-prompter.js";
import {
  assertDoctorServiceSelection,
  isServiceRepairExternallyManaged,
  resolveServiceRepairPolicy,
} from "./doctor-service-repair-policy.js";

async function inspectNodeServiceRepair(env: NodeJS.ProcessEnv) {
  if (!isDefaultInstallIdentity(env) || resolveIsNixMode(env)) {
    return undefined;
  }
  const service = resolveNodeService();
  const command = await service.readCommand(env, { requireEffective: true });
  const managed = resolveManagedGatewayServiceCommand(command);
  if (!command || !managed) {
    return undefined;
  }
  const { position } = resolveRuntimeScriptPosition(managed.programArguments);
  if (typeof position !== "number") {
    if (
      position.kind === "not-runtime" &&
      managed.programArguments.some(
        (arg, index, args) =>
          /[\\/]dist[\\/]index\.m?js$/u.test(arg) &&
          args[index + 1] === "node" &&
          args[index + 2] === "run",
      )
    ) {
      return "Node service starts through a wrapper that Doctor does not rewrite; automatic node updates remain unavailable. Preserve its settings, then replace it with openclaw node install --force.";
    }
    return undefined;
  }
  if (
    !/[\\/]dist[\\/]index\.m?js$/u.test(managed.programArguments[position] ?? "") ||
    managed.programArguments[position + 1] !== "node" ||
    managed.programArguments[position + 2] !== "run"
  ) {
    return undefined;
  }
  const policy = resolveServiceRepairPolicy(env);
  if (isServiceRepairExternallyManaged(policy, env)) {
    return "Node service is managed externally; its launcher was left unchanged. Repair it through your supervisor to enable automatic node updates.";
  }
  if (hasGatewayServiceLauncherOverride(command) || managed.environment?.OPENCLAW_WRAPPER?.trim()) {
    return "Node service has a custom launcher. Update that launcher to invoke openclaw.mjs or dist/entry.js; it was left unchanged.";
  }
  const root = await resolveOpenClawPackageRoot({ argv1: managed.programArguments[position] });
  if (!root) {
    return "Node service package ownership could not be verified; its definition was left unchanged.";
  }
  const owner = await readInstallOwner(root);
  if (owner) {
    return formatInstallOwnerMessage(owner);
  }
  const programArguments = [...managed.programArguments];
  programArguments[position] = await resolveNodeServiceEntrypoint(
    managed.programArguments[position],
  );
  const serviceEnv = mergeGatewayServiceEnv(env, command);
  assertDoctorServiceSelection(env, serviceEnv);
  const nativeEnv = { ...serviceEnv, ...resolveNodeServiceIdentityEnvironment(serviceEnv) };
  const drift: ServiceDefinitionDrift[] = [];
  let driftError: string | undefined;
  if (process.platform === "darwin") {
    const { auditLaunchdDefinition } = await import("../daemon/service-audit-launchd.js");
    await auditLaunchdDefinition(nativeEnv, [], drift, undefined, true);
  } else if (process.platform === "linux") {
    const { auditSystemdUnit } = await import("../daemon/service-audit-systemd.js");
    driftError = await auditSystemdUnit(nativeEnv, [], undefined, command, drift, true);
  } else if (process.platform === "win32") {
    const { auditScheduledTaskDefinition } = await import("../daemon/service-audit-schtasks.js");
    await auditScheduledTaskDefinition(nativeEnv, drift, undefined, {
      ...managed,
      programArguments,
    });
  }
  // The native installer preserves arguments/env but needs a transaction to preserve custom policy.
  // Leave customized definitions with their owner instead of silently resetting those settings.
  if (driftError || drift.some((fact) => fact.kind !== "outdated")) {
    return "Node service has custom or unverified native settings. Reinstall with openclaw node install --force after preserving those settings; it was left unchanged.";
  }
  const capability = await service.readDefinitionMutationCapability?.({
    env: serviceEnv,
    environment: managed.environment,
  });
  if (capability) {
    assertServiceDefinitionWritable(capability);
  }
  const state = await service.readRuntime(serviceEnv, {
    commandInspection: { kind: "present", command },
  });
  if (state.status !== "running" && state.status !== "stopped") {
    return "Node service runtime could not be inspected; its launcher was left unchanged. Run openclaw doctor --fix when the service manager is available.";
  }
  if (policy === "update" && state.status !== "stopped") {
    return "Node service repair deferred while the node is running; its launcher was left unchanged. Stop the node, then rerun openclaw update or openclaw doctor --fix to enable automatic node updates.";
  }
  return { service, command, managed, serviceEnv, nativeEnv, programArguments, state, policy };
}

export async function checkNodeServiceRepairPending(
  env: NodeJS.ProcessEnv,
): Promise<{ pending: DoctorMaintenancePending; warning: string | undefined }> {
  const repair = await inspectNodeServiceRepair(env);
  const warning = typeof repair === "string" ? repair : undefined;
  if (warning) {
    note(warning, "Node service");
  }
  return { pending: typeof repair === "object" ? "work" : "none", warning };
}

/** Repair the shipped direct-entry node definition without rebuilding its launch options. */
export async function maybeRepairNodeServiceConfig(
  runtime: RuntimeEnv,
  prompter: DoctorPrompter,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  try {
    const repair = await inspectNodeServiceRepair(env);
    if (typeof repair === "string") {
      note(repair, "Node service");
      return repair;
    }
    if (!repair) {
      return undefined;
    }
    const { service, command, managed, serviceEnv, nativeEnv, programArguments, state, policy } =
      repair;
    const confirmRepair =
      policy === "update" ? prompter.confirmAutoFix : prompter.confirmRuntimeRepair;
    if (
      !(await confirmRepair({
        message: "Repair the node service launcher?",
        initialValue: true,
      }))
    ) {
      const warning =
        "Node service launcher was left unchanged. Run openclaw doctor --fix to enable automatic node updates.";
      note(warning, "Node service");
      return warning;
    }
    const pin = await withDaemonRuntimePinMigration(nativeEnv, () =>
      readDaemonRuntimePin({ kind: "node", env: serviceEnv }, command),
    );
    const args = {
      env: serviceEnv,
      stdout: process.stdout,
      ...managed,
      programArguments,
      preserveAutoStart: true,
      runtimePinUpdate: { expected: pin, pin: pin.pin, requireDefinitionMatch: true as const },
      beforeMutation: async () => {
        const currentPolicy = resolveServiceRepairPolicy(env);
        if (
          isServiceRepairExternallyManaged(currentPolicy, env) ||
          (currentPolicy === "update" &&
            (
              await service.readRuntime(serviceEnv, {
                commandInspection: { kind: "present", command },
              })
            ).status !== "stopped") ||
          !isDeepStrictEqual(await service.readCommand(env, { requireEffective: true }), command)
        ) {
          throw new Error(
            "Node service changed during Doctor; rerun doctor to inspect its current definition.",
          );
        }
      },
      warn: (message: string) => note(message, "Node service"),
    };
    if (state.status === "running") {
      await service.install(args);
      if (process.platform === "win32") {
        await service.restart({ env: serviceEnv, stdout: process.stdout });
      }
      note(
        "Node service launcher repaired. If the node is not running, run openclaw node start after Doctor exits; restart a running node if it still reports the old launcher.",
        "Node service",
      );
    } else {
      await service.stage(args);
      note(
        "Node service launcher repaired; its stopped state was preserved. Run openclaw node start when ready.",
        "Node service",
      );
    }
    return undefined;
  } catch (error) {
    if (error instanceof GatewayServiceAuthorityError || hasCommandProcessCleanupError(error)) {
      throw error;
    }
    const warning = `Node service repair did not complete: ${String(error)}`;
    runtime.error(warning);
    return warning;
  }
}
