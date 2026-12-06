import { note } from "../../packages/terminal-core/src/note.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveActiveMemoryBackendConfig } from "../plugins/memory-runtime.js";
import {
  formatMemoryDoctorAgentMessage,
  resolveMemoryDoctorAgentScopes,
} from "./doctor-memory-scope.js";
import type { DoctorPrompter } from "./doctor-prompter.js";
import { maybeRepairWorkspaceMemoryHealth } from "./doctor-workspace.js";

export async function maybeRepairMemoryRecallHealth({
  cfg,
  prompter,
}: {
  cfg: OpenClawConfig;
  prompter: DoctorPrompter;
}): Promise<void> {
  const scopes = resolveMemoryDoctorAgentScopes(cfg);
  const labelAgent = scopes.length > 1;
  for (const { agentId, workspaceDir } of scopes) {
    try {
      if (resolveActiveMemoryBackendConfig({ cfg, agentId })?.backend !== "provider-runtime") {
        await maybeRepairWorkspaceMemoryHealth({
          prompter,
          scope: { agentId, workspaceDir, labelAgent },
        });
      }
    } catch (error) {
      note(
        formatMemoryDoctorAgentMessage(
          agentId,
          labelAgent,
          "Memory workspace repair could not be completed: " + formatErrorMessage(error),
        ),
        "Memory search",
      );
    }
  }
}
