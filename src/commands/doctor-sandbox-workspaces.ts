import { note } from "../../packages/terminal-core/src/note.js";
import {
  inspectSharedSandboxWorkspaceRepair,
  runSharedSandboxWorkspaceRepair,
} from "../agents/sandbox/workspace-layout.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCommandProcessSignal } from "../process/exec-spawn.js";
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
    const roots = await inspectSharedSandboxWorkspaceRepair(config);
    if (roots.length === 0) {
      return [];
    }
    if (prompter.shouldRepair) {
      throw new Error("Sandbox workspace repair requires exclusive maintenance ownership");
    }
    note(
      [
        "Shared sandbox workspace preparation is pending:",
        ...roots.map((rootDir) => `- ${rootDir}`),
        "The Gateway prepares these workspaces automatically. Run openclaw doctor --fix to retry now.",
      ].join("\n"),
      "Sandbox workspaces",
    );
    return [];
  }
  const result = await runSharedSandboxWorkspaceRepair({
    config,
    assertCurrent: () => maintenance.assertOwnerCurrent(),
    signal: resolveCommandProcessSignal(),
  });
  if (result.repaired > 0 || result.warnings.length > 0) {
    note(
      [
        ...(result.repaired > 0
          ? [`Prepared ${result.repaired} shared sandbox workspace(s).`]
          : []),
        ...result.warnings,
      ].join("\n"),
      "Sandbox workspaces",
    );
  }
  return result.warnings;
}
