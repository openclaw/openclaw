import { note } from "../../packages/terminal-core/src/note.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readMemorySearchManagerStatus } from "../memory-host-sdk/host/types.js";
import {
  auditShortTermPromotionArtifacts,
  repairShortTermPromotionArtifacts,
} from "../plugin-sdk/memory-core-bundled-runtime.js";
import { createPluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import {
  getActiveMemorySearchManagerCore,
  resolveActiveMemoryBackendConfig,
} from "../plugins/memory-runtime.js";
import { loadBundledPluginPublicArtifactModuleSync } from "../plugins/public-surface-loader.js";
import {
  formatMemoryDoctorAgentMessage,
  resolveMemoryDoctorAgentScopes,
} from "./doctor-memory-scope.js";
import type { DoctorPrompter } from "./doctor-prompter.js";
import { maybeRepairWorkspaceMemoryHealth } from "./doctor-workspace.js";

type RetiredOutputApi = {
  inspectRetiredDreamingOutput: (
    workspaceDir: string,
    store: typeof openRetirementStore,
  ) => Promise<{ outputs: Array<{ path: string }>; exportPath: string }>;
  settleRetiredDreamingOutput: (
    workspaceDir: string,
    store: typeof openRetirementStore,
    choice: "keep" | "export" | "discard",
  ) => Promise<{ choice: "keep" | "export" | "discard"; exportPath?: string } | undefined>;
};

const openRetirementStore = <T>(options: Parameters<typeof createPluginStateKeyedStore<T>>[1]) =>
  createPluginStateKeyedStore<T>("memory-core", options);

async function runMemoryRecallHealth(
  cfg: OpenClawConfig,
  prompter?: DoctorPrompter,
  deep = true,
): Promise<void> {
  const scopes = resolveMemoryDoctorAgentScopes(cfg);
  const inspected = new Set<string>();
  for (const scope of scopes) {
    const agentMessage = (message: string) =>
      formatMemoryDoctorAgentMessage(scope.agentId, scopes.length > 1, message);
    const report = (message: string) => note(agentMessage(message), "Memory");
    try {
      if (!inspected.has(scope.workspaceDir)) {
        inspected.add(scope.workspaceDir);
        const retirement = loadBundledPluginPublicArtifactModuleSync<RetiredOutputApi>({
          dirName: "memory-core",
          artifactBasename: "doctor-contract-api.js",
        });
        const output = await retirement.inspectRetiredDreamingOutput(
          scope.workspaceDir,
          openRetirementStore,
        );
        if (output.outputs.length) {
          report(
            [
              "Bundled Dreaming has been removed. Your transcripts, notes, backfill data, and promoted memories are unchanged.",
              `Marked generated sections: ${output.outputs.map((entry) => entry.path).join(", ")}`,
              `Export moves marked generated sections to ${output.exportPath}; it does not expire.`,
              "Diaries and unmarked reports stay in place, including your annotations and backfill entries.",
            ].join("\n"),
          );
          const choice = await prompter?.selectRuntimeRepair<"keep" | "export" | "discard">(
            {
              message: agentMessage("What should happen to the retired Dreaming output?"),
              options: [
                { value: "keep", label: "Keep it where it is" },
                { value: "export", label: "Export the marked generated sections" },
                { value: "discard", label: "Discard the marked generated sections" },
              ],
              initialValue: "keep",
            },
            undefined,
          );
          if (choice) {
            const result = await retirement.settleRetiredDreamingOutput(
              scope.workspaceDir,
              openRetirementStore,
              choice,
            );
            if (result) {
              report(
                result.choice === "export"
                  ? `Dreaming output exported to ${result.exportPath}.`
                  : result.choice === "keep"
                    ? "Dreaming output kept. You will not be asked again."
                    : "Generated Dreaming output discarded.",
              );
            }
          } else {
            report(
              `Output kept pending your choice. Run ${formatCliCommand("openclaw doctor")} interactively to keep, export, or discard it once.`,
            );
          }
        }
      }
    } catch (error) {
      report(`Retired Dreaming output could not be processed: ${formatErrorMessage(error)}`);
    }
    try {
      if (
        !deep ||
        resolveActiveMemoryBackendConfig({ cfg, agentId: scope.agentId })?.backend ===
          "provider-runtime"
      ) {
        continue;
      }
      if (prompter) {
        await maybeRepairWorkspaceMemoryHealth({
          prompter,
          scope: {
            agentId: scope.agentId,
            workspaceDir: scope.workspaceDir,
            labelAgent: scopes.length > 1,
          },
        });
      }
      const { manager } = await getActiveMemorySearchManagerCore({
        cfg,
        agentId: scope.agentId,
        purpose: "status",
      });
      if (!manager) {
        continue;
      }
      let workspaceDir: string | undefined;
      try {
        workspaceDir = (await readMemorySearchManagerStatus(manager)).workspaceDir?.trim();
      } finally {
        await manager.close?.().catch(() => undefined);
      }
      if (!workspaceDir) {
        continue;
      }
      const audit = await auditShortTermPromotionArtifacts({ workspaceDir });
      if (!audit.issues.length) {
        continue;
      }
      report(
        [
          "Memory recall artifacts need attention:",
          ...audit.issues.map((issue) => issue.message),
          `Fix: ${formatCliCommand("openclaw doctor --fix")} or ${formatCliCommand("openclaw memory status --fix")}`,
        ].join("\n"),
      );
      if (
        prompter &&
        audit.issues.some((issue) => issue.fixable) &&
        (await prompter.confirmRuntimeRepair({
          message: agentMessage("Repair memory recall artifacts and stale locks?"),
          initialValue: true,
        }))
      ) {
        const repair = await repairShortTermPromotionArtifacts({ workspaceDir });
        if (repair.changed) {
          report(
            [
              "Memory recall artifacts repaired:",
              repair.rewroteStore ? "rewrote recall store" : "",
              repair.removedStaleLock ? "removed stale promotion lock" : "",
            ]
              .filter(Boolean)
              .join("\n"),
          );
        }
      }
    } catch (error) {
      report(`Memory maintenance could not be completed: ${formatErrorMessage(error)}`);
    }
  }
}

export async function noteMemoryRecallHealth(cfg: OpenClawConfig, deep = true): Promise<void> {
  return runMemoryRecallHealth(cfg, undefined, deep);
}

export async function maybeRepairMemoryRecallHealth(params: {
  cfg: OpenClawConfig;
  prompter: DoctorPrompter;
}): Promise<void> {
  return runMemoryRecallHealth(params.cfg, params.prompter);
}
