import { createHash } from "node:crypto";
import path from "node:path";
import { root } from "@openclaw/fs-safe/root";
import { note } from "../../packages/terminal-core/src/note.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveActiveMemoryBackendConfig } from "../plugins/memory-runtime.js";
import { resolveMemoryDoctorAgentScopes } from "./doctor-memory-scope.js";
import type { DoctorPrompter } from "./doctor-prompter.js";
import { retiredMemoryOwner } from "./doctor-retired-memory.js";
import { maybeRepairWorkspaceMemoryHealth } from "./doctor-workspace.js";

const exportDir = "memory/dreaming/exported";

async function retireReports(workspaceDir: string, prompter: DoctorPrompter) {
  const review = retiredMemoryOwner(process.env)?.reports(workspaceDir);
  if (!review) {
    return;
  }
  const pending = await review.pending();
  if (!pending.size) {
    return;
  }
  const files = await root(workspaceDir, {
    hardlinks: "reject",
    symlinks: "reject",
    mutationSymlinks: "reject",
  });
  const reports = new Map<string, string>();
  for (const [relative, hash] of pending) {
    if (await review.matches(relative, hash)) {
      reports.set(relative, hash);
    } else {
      await review.settle(relative, hash);
    }
  }
  if (!reports.size) {
    return;
  }
  const choice = await prompter.selectRuntimeRepair<"keep" | "export" | "discard">(
    {
      message: `Dreaming was retired. What should happen to ${reports.size} generated report(s) under ${path.join(workspaceDir, "memory/dreaming")}? Notes, diary, saved memories and transcripts stay in place.`,
      initialValue: "keep",
      options: [
        { value: "keep", label: "Keep in place" },
        { value: "export", label: `Move to ${exportDir} in this workspace` },
        { value: "discard", label: "Permanently discard these reports" },
      ],
    },
    undefined,
  );
  if (!choice) {
    return;
  }
  if (choice === "keep") {
    for (const [relative, hash] of reports) {
      await review.settle(relative, hash);
    }
    return;
  }
  for (const [relative, hash] of reports) {
    const file = await files.read(relative);
    if (
      createHash("sha256").update(file.buffer).digest("hex") !== hash ||
      !(await review.matches(relative, hash))
    ) {
      throw new Error(`Report changed during review: ${relative}. Run Doctor again.`);
    }
    if (choice === "export") {
      const dest = path.join(exportDir, path.relative("memory/dreaming", relative));
      await files.mkdir(path.dirname(dest), { private: true });
      await files.move(relative, dest, { overwrite: false });
    } else if (choice === "discard") {
      await files.remove(relative, { recursive: false });
    }
    await review.settle(relative, hash);
  }
}

export async function maybeRepairMemoryRecallHealth({
  cfg,
  prompter,
}: {
  cfg: OpenClawConfig;
  prompter: DoctorPrompter;
}): Promise<void> {
  const scopes = resolveMemoryDoctorAgentScopes(cfg);
  const reviewed = new Set<string>();
  for (const { agentId, workspaceDir } of scopes) {
    try {
      if (resolveActiveMemoryBackendConfig({ cfg, agentId })?.backend !== "provider-runtime") {
        await maybeRepairWorkspaceMemoryHealth({
          prompter,
          scope: { agentId, workspaceDir, labelAgent: scopes.length > 1 },
        });
      }
      if (
        prompter.repairMode.canPrompt &&
        !prompter.repairMode.updateInProgress &&
        !reviewed.has(workspaceDir)
      ) {
        reviewed.add(workspaceDir);
        await retireReports(workspaceDir, prompter);
      }
    } catch (error) {
      note(
        `Memory repair for ${agentId} could not be completed: ${formatErrorMessage(error)}`,
        "Memory search",
      );
    }
  }
}
