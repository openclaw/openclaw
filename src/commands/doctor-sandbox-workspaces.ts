import { note } from "../../packages/terminal-core/src/note.js";
import {
  inspectSharedSandboxWorkspaceFileRecovery,
  inspectSharedSandboxWorkspaceRepair,
  runSharedSandboxWorkspaceRepair,
} from "../agents/sandbox/workspace-layout.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCommandProcessSignal } from "../process/exec-spawn.js";
import { SANDBOX_WORKSPACE_PREPARATION_NOTICE } from "../shared/sandbox-workspace-preparation.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";
import type { DoctorPrompter } from "./doctor-prompter.js";

export async function checkSharedSandboxWorkspaceRepairPending(
  config: OpenClawConfig,
  prompter: Pick<DoctorPrompter, "shouldRepair">,
): Promise<DoctorMaintenancePending> {
  return prompter.shouldRepair && (await inspectSharedSandboxWorkspaceRepair(config)).length > 0
    ? "work"
    : "none";
}

export async function maybeRepairSharedSandboxWorkspaces(
  config: OpenClawConfig,
  prompter: Pick<DoctorPrompter, "shouldRepair">,
): Promise<string[]> {
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (!prompter.shouldRepair || !maintenance?.ownsSchemaMaintenance) {
    const [roots, recovery] = await Promise.all([
      inspectSharedSandboxWorkspaceRepair(config),
      inspectSharedSandboxWorkspaceFileRecovery(config),
    ]);
    if (roots.length === 0 && recovery.length === 0) {
      return [];
    }
    if (prompter.shouldRepair && roots.length > 0) {
      throw new Error("Sandbox workspace repair requires exclusive maintenance ownership");
    }
    note(
      [
        ...(roots.length > 0
          ? [
              "Shared sandbox workspace preparation is pending:",
              ...roots.map((rootDir) => `- ${rootDir}`),
              "The Gateway prepares these workspaces automatically. Run openclaw doctor --fix to retry now.",
            ]
          : []),
        ...recovery,
      ].join("\n"),
      "Sandbox workspaces",
    );
    return recovery;
  }
  const result = await runSharedSandboxWorkspaceRepair({
    config,
    assertCurrent: () => maintenance.assertOwnerCurrent(),
    signal: resolveCommandProcessSignal(),
    onPreparation: () => note(SANDBOX_WORKSPACE_PREPARATION_NOTICE, "Sandbox workspaces"),
  });
  const warnings = [
    ...result.warnings,
    ...(await inspectSharedSandboxWorkspaceFileRecovery(config)),
  ];
  if (result.repaired > 0 || warnings.length > 0) {
    note(
      [
        ...(result.repaired > 0
          ? [`Prepared ${result.repaired} shared sandbox workspace(s).`]
          : []),
        ...warnings,
      ].join("\n"),
      "Sandbox workspaces",
    );
  }
  return warnings;
}
