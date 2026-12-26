import { note } from "../../packages/terminal-core/src/note.js";
import {
  inspectSharedSandboxWorkspaceFileRecovery,
  inspectSharedSandboxWorkspaceRepair,
  runSharedSandboxWorkspaceRepair,
} from "../agents/sandbox/workspace-layout.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCommandProcessSignal } from "../process/exec-spawn.js";
import {
  SANDBOX_WORKSPACE_PREPARATION_NOTICE,
  SANDBOX_WORKSPACE_RECOVERY_NOTICE,
} from "../shared/sandbox-workspace-preparation.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";
import type { DoctorPrompter } from "./doctor-prompter.js";

export async function checkSharedSandboxWorkspaceRepairPending(
  config: OpenClawConfig,
  prompter: Pick<DoctorPrompter, "shouldRepair">,
): Promise<DoctorMaintenancePending> {
  return prompter.shouldRepair &&
    (await withArtifactPreservingStateReads(() => inspectSharedSandboxWorkspaceRepair(config)))
      .length > 0
    ? "work"
    : "none";
}

export async function maybeRepairSharedSandboxWorkspaces(
  config: OpenClawConfig,
  prompter: Pick<DoctorPrompter, "shouldRepair"> &
    Partial<Pick<DoctorPrompter, "selectRuntimeRepair">>,
): Promise<string[]> {
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (!prompter.shouldRepair || !maintenance?.ownsSchemaMaintenance) {
    const [roots, recovery] = await withArtifactPreservingStateReads(() =>
      Promise.all([
        inspectSharedSandboxWorkspaceRepair(config),
        inspectSharedSandboxWorkspaceFileRecovery(config),
      ]),
    );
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
              "These shared workspaces still need preparation:",
              ...roots.map((rootDir) => `- ${rootDir}`),
              "OpenClaw prepares them automatically. Run openclaw doctor --fix to retry now.",
            ]
          : []),
        ...(roots.length === 0 && recovery.length > 0 ? [SANDBOX_WORKSPACE_RECOVERY_NOTICE] : []),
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
    chooseSeparateWorkspace: async ({ rootDir, workspaceDir, reason }) => {
      const choice = await prompter.selectRuntimeRepair?.(
        {
          message:
            reason === "existing"
              ? `The proposed shared workspace ${workspaceDir} already contains files. How should OpenClaw proceed?`
              : reason === "inventory"
                ? `OpenClaw cannot list the existing workspace files at ${rootDir}. How should it prepare this shared workspace?`
                : `OpenClaw cannot verify directory access for ${rootDir}. How should it prepare this shared workspace?`,
          options: [
            { value: "pending", label: "Keep preparation pending" },
            {
              value: "fresh",
              label: `Use ${workspaceDir} with the files already there`,
              hint: `Files in ${workspaceDir} will be available to shared sandboxes. Other files remain at ${rootDir}.`,
            },
          ],
          initialValue: "pending",
        },
        "pending",
      );
      return choice === "fresh" ? "fresh" : undefined;
    },
  });
  const recovery = await inspectSharedSandboxWorkspaceFileRecovery(config);
  const warnings = [...result.warnings, ...recovery];
  if (result.repaired > 0 || warnings.length > 0) {
    note(
      [
        ...(result.repaired > 0 ? [`Shared workspaces prepared: ${result.repaired}.`] : []),
        ...(!result.pending && recovery.length > 0 ? [SANDBOX_WORKSPACE_RECOVERY_NOTICE] : []),
        ...warnings,
      ].join("\n"),
      "Sandbox workspaces",
    );
  }
  return warnings;
}
