import {
  resolveOnboardingWorkspaceConflict,
  type OnboardingWorkspaceConflict,
} from "../commands/onboard-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { inspectWorkspacePath } from "../infra/workspace-path.js";
import { displayPath, resolveUserPath } from "../utils.js";
import { t } from "./i18n/index.js";
import type { WizardPrompter } from "./prompts.js";

export function validateSetupWorkspacePath(workspaceDir: string): string | undefined {
  return inspectWorkspacePath(workspaceDir)?.message;
}

export async function resolveSetupWorkspaceSelection(params: {
  baseConfig: OpenClawConfig;
  requestedWorkspaceDir: string;
  prompter: WizardPrompter;
  canConfirmMove?: boolean;
  hasAuthoredRoster?: boolean;
  approvedWorkspaceDir?: string;
}): Promise<{
  workspaceDir: string;
  allowWorkspaceChange: boolean;
  conflict?: OnboardingWorkspaceConflict;
}> {
  const workspaceError = validateSetupWorkspacePath(params.requestedWorkspaceDir);
  if (workspaceError) {
    throw new Error(workspaceError);
  }
  if (
    params.approvedWorkspaceDir &&
    resolveUserPath(params.approvedWorkspaceDir) === resolveUserPath(params.requestedWorkspaceDir)
  ) {
    return { workspaceDir: params.requestedWorkspaceDir, allowWorkspaceChange: true };
  }
  const conflict =
    params.hasAuthoredRoster === false
      ? undefined
      : resolveOnboardingWorkspaceConflict(params.baseConfig, params.requestedWorkspaceDir);
  if (!conflict) {
    return { workspaceDir: params.requestedWorkspaceDir, allowWorkspaceChange: false };
  }
  await params.prompter.note(
    t("wizard.setup.workspaceConflictNotice", {
      current: displayPath(conflict.currentWorkspaceDir),
      requested: displayPath(conflict.requestedWorkspaceDir),
    }),
    t("wizard.setup.workspaceConflictTitle"),
  );
  const allowWorkspaceChange =
    params.canConfirmMove !== false &&
    (await params.prompter.confirm({
      message: t("wizard.setup.workspaceConflictConfirm"),
      initialValue: false,
    }));
  return {
    workspaceDir: allowWorkspaceChange
      ? params.requestedWorkspaceDir
      : conflict.currentWorkspaceDir,
    allowWorkspaceChange,
    conflict,
  };
}
