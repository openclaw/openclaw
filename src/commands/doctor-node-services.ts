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
import type { DoctorPrompter } from "./doctor-prompter.js";
import {
  assertDoctorServiceSelection,
  isServiceRepairExternallyManaged,
  resolveServiceRepairPolicy,
} from "./doctor-service-repair-policy.js";

async function inspectNodeServiceRepair(env: NodeJS.ProcessEnv, report?: typeof note) {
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
      report?.(
        "Node service starts through a wrapper that Doctor does not rewrite; automatic node updates remain unavailable. Preserve its settings, then replace it with openclaw node install --force.",
        "Node service",
      );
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
    report?.(
      "Node service is managed externally; its launcher was left unchanged. Repair it through your supervisor to enable automatic node updates.",
      "Node service",
    );
    return undefined;
  }
  if (hasGatewayServiceLauncherOverride(command) || managed.environment?.OPENCLAW_WRAPPER?.trim()) {
    report?.(
      "Node service has a custom launcher. Update that launcher to invoke openclaw.mjs or dist/entry.js; it was left unchanged.",
      "Node service",
    );
    return undefined;
  }
  const root = await resolveOpenClawPackageRoot({ argv1: managed.programArguments[position] });
  if (!root) {
    report?.(
      "Node service package ownership could not be verified; its definition was left unchanged.",
      "Node service",
    );
    return undefined;
  }
  const owner = await readInstallOwner(root);
  if (owner) {
    report?.(formatInstallOwnerMessage(owner), "Node service");
    return undefined;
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
    report?.(
      "Node service has custom or unverified native settings. Reinstall with openclaw node install --force after preserving those settings; it was left unchanged.",
      "Node service",
    );
    return undefined;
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
    report?.(
      "Node service runtime could not be inspected; its launcher was left unchanged. Run openclaw doctor --fix when the service manager is available.",
      "Node service",
    );
    return undefined;
  }
  if (policy === "update" && state.status !== "stopped") {
    report?.(
      "Node service repair deferred while the node is running; its launcher was left unchanged. Stop the node, then rerun openclaw update or openclaw doctor --fix to enable automatic node updates.",
      "Node service",
    );
    return undefined;
  }
  return { service, command, managed, serviceEnv, nativeEnv, programArguments, state, policy };
}

export async function checkNodeServiceRepairPending(env: NodeJS.ProcessEnv) {
  return (await inspectNodeServiceRepair(env, note)) ? "work" : "none";
}

/** Repair the shipped direct-entry node definition without rebuilding its launch options. */
export async function maybeRepairNodeServiceConfig(
  runtime: RuntimeEnv,
  prompter: DoctorPrompter,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    const repair = await inspectNodeServiceRepair(env, note);
    if (!repair) {
      return;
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
      note(
        "Node service launcher was left unchanged. Run openclaw doctor --fix to enable automatic node updates.",
        "Node service",
      );
      return;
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
  } catch (error) {
    if (error instanceof GatewayServiceAuthorityError || hasCommandProcessCleanupError(error)) {
      throw error;
    }
    runtime.error(`Node service repair did not complete: ${String(error)}`);
  }
}
