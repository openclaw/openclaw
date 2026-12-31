import path from "node:path";
import { cancel, confirm, isCancel, multiselect } from "@clack/prompts";
import { styleSelectParams } from "../../packages/terminal-core/src/prompt-select-styled-params.js";
import {
  stylePromptMessage,
  stylePromptTitle,
} from "../../packages/terminal-core/src/prompt-style.js";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveGatewaySupervisorLogPaths } from "../daemon/restart-logs.js";
import { formatErrorMessage } from "../infra/errors.js";
import { withoutFileLogging } from "../logging/state.js";
import type { RuntimeEnv } from "../runtime.js";
import { resolveHomeDir } from "../utils.js";
import { resolveCleanupPlanForDryRun, resolveCleanupPlanForRemoval } from "./cleanup-plan.js";
import { stopGatewayForCleanup } from "./cleanup-service.js";
import { removePath, removeStateAndLinkedPaths, removeWorkspaceDirs } from "./cleanup-utils.js";

type UninstallScope = "service" | "state" | "workspace" | "app";

type UninstallOptions = {
  service?: boolean;
  state?: boolean;
  workspace?: boolean;
  app?: boolean;
  all?: boolean;
  yes?: boolean;
  nonInteractive?: boolean;
  dryRun?: boolean;
};

async function removeMacApp(runtime: RuntimeEnv, dryRun?: boolean): Promise<boolean> {
  if (process.platform !== "darwin") {
    runtime.log("macOS app cleanup is not applicable on this platform.");
    return true;
  }
  const result = await removePath("/Applications/OpenClaw.app", runtime, {
    dryRun,
    label: "/Applications/OpenClaw.app",
  });
  return result.ok;
}

export async function uninstallCommand(runtime: RuntimeEnv, opts: UninstallOptions) {
  const scopes = new Set(
    (["service", "state", "workspace", "app"] as const).filter((scope) => opts.all || opts[scope]),
  );
  const interactive = !opts.nonInteractive;
  if (!interactive && !opts.yes) {
    runtime.error(
      `Non-interactive uninstall requires --yes. Preview first with ${formatCliCommand("openclaw uninstall --dry-run --all")}.`,
    );
    runtime.exit(1);
    return;
  }

  if (scopes.size === 0) {
    if (!interactive) {
      runtime.error(
        `Non-interactive uninstall requires explicit scopes. Use --all, or choose scopes such as --service --state.`,
      );
      runtime.exit(1);
      return;
    }
    if (!process.stdin.isTTY) {
      runtime.error(
        `Uninstall needs an interactive terminal to choose components. Preview all components with ${formatCliCommand("openclaw uninstall --dry-run --all")}, or specify the scopes to preview.`,
      );
      runtime.exit(1);
      return;
    }
    const selection = await multiselect<UninstallScope>(
      styleSelectParams({
        message: "Uninstall which components?",
        options: [
          {
            value: "service",
            label: "Gateway service",
            hint: "launchd / systemd / schtasks",
          },
          { value: "state", label: "State + config", hint: "~/.openclaw" },
          { value: "workspace", label: "Workspace", hint: "agent files" },
          {
            value: "app",
            label: "macOS app",
            hint: "/Applications/OpenClaw.app",
          },
        ],
        initialValues: ["service"],
      }),
    );
    if (typeof selection === "symbol") {
      cancel(stylePromptTitle("Uninstall cancelled.") ?? "Uninstall cancelled.");
      runtime.exit(0);
      return;
    }
    for (const value of selection) {
      scopes.add(value);
    }
  }

  if (scopes.size === 0) {
    runtime.log("Nothing selected.");
    return;
  }

  if (interactive && !opts.yes && !opts.dryRun) {
    if (!process.stdin.isTTY) {
      runtime.error(
        `Uninstall needs an interactive terminal to confirm removal. Add --dry-run to preview the selected components, or add --non-interactive --yes to remove them.`,
      );
      runtime.exit(1);
      return;
    }
    const ok = await confirm({
      message: stylePromptMessage("Proceed with uninstall?"),
    });
    if (isCancel(ok) || !ok) {
      cancel(stylePromptTitle("Uninstall cancelled.") ?? "Uninstall cancelled.");
      runtime.exit(0);
      return;
    }
  }

  const remove = () => uninstallSelected(runtime, scopes, Boolean(opts.dryRun));
  return process.platform === "darwin" && scopes.size === 1 && scopes.has("service")
    ? withoutFileLogging(remove)
    : remove();
}

async function uninstallSelected(
  runtime: RuntimeEnv,
  scopes: ReadonlySet<UninstallScope>,
  dryRun: boolean,
) {
  let stateRemoved = false;
  let workspaceBlocked = false;
  let workspaceFailures: string[] | undefined;
  let failed = false;
  let serviceSafe = true;
  const attemptCleanup = async <T>(
    failureMessage: string,
    action: () => Promise<T>,
  ): Promise<T | undefined> => {
    try {
      return await action();
    } catch (error) {
      runtime.error(`${failureMessage}: ${formatErrorMessage(error)}`);
      failed = true;
      return undefined;
    }
  };
  const removesLocalData = scopes.has("state") || scopes.has("workspace");

  if (removesLocalData) {
    runtime.log(`Recommended first: ${formatCliCommand("openclaw backup create")}`);
  }

  if (scopes.has("service")) {
    const operation = removesLocalData ? "uninstall-with-data" : "uninstall";
    if (dryRun) {
      runtime.log("[dry-run] remove gateway service");
      if (process.platform === "darwin") {
        const { stdoutPath } = resolveGatewaySupervisorLogPaths(process.env);
        runtime.log(`[dry-run] service log is not removed: ${stdoutPath}`);
      }
    } else if (!(await stopGatewayForCleanup(runtime, operation))) {
      serviceSafe = false;
      failed = true;
    }
  }

  let cleanupPlan;
  if (removesLocalData && serviceSafe) {
    cleanupPlan = await attemptCleanup("Failed to prepare local data cleanup", () =>
      dryRun ? resolveCleanupPlanForDryRun(runtime) : resolveCleanupPlanForRemoval(runtime),
    );
    if (!cleanupPlan) {
      failed = true;
    }
  } else if (removesLocalData) {
    runtime.error("State and workspace cleanup blocked because gateway service teardown failed.");
  }

  if (scopes.has("state") && cleanupPlan) {
    const { workspaceDirs, env } = cleanupPlan;
    const state = await attemptCleanup("State cleanup failed", () =>
      removeStateAndLinkedPaths(cleanupPlan, runtime, {
        dryRun,
        preserveInstallation: scopes.has("service")
          ? process.platform === "win32"
            ? "cli"
            : undefined
          : "service",
        preservePaths: scopes.has("workspace") ? [] : workspaceDirs,
        preserveDefaultWorkspaces: !scopes.has("workspace"),
        removeCompletionHooks: true,
        beforeReleaseRemoval: scopes.has("workspace")
          ? async (protectedPaths) => {
              workspaceFailures = await removeWorkspaceDirs(workspaceDirs, runtime, {
                env,
                protectedPaths,
              });
            }
          : undefined,
      }),
    );
    stateRemoved = state ?? false;
    workspaceBlocked = state === undefined && workspaceFailures === undefined;
    failed ||= !stateRemoved;
  }

  if (scopes.has("workspace") && cleanupPlan && workspaceBlocked) {
    runtime.error("Workspace cleanup blocked because state cleanup could not safely complete.");
  } else if (scopes.has("workspace") && cleanupPlan) {
    workspaceFailures ??= await attemptCleanup("Workspace cleanup failed", () =>
      removeWorkspaceDirs(cleanupPlan.workspaceDirs, runtime, {
        dryRun,
        removeStateRows: !stateRemoved,
        retainedState: stateRemoved ? undefined : cleanupPlan,
        env: cleanupPlan.env,
      }),
    );
    if (workspaceFailures && workspaceFailures.length > 0) {
      runtime.error(`Workspace cleanup incomplete: ${workspaceFailures.join(", ")}`);
      failed = true;
    }
  }

  if (scopes.has("app")) {
    const app = await attemptCleanup("App cleanup failed", () => removeMacApp(runtime, dryRun));
    failed ||= app !== true;
  }

  if (!failed) {
    runtime.log("CLI removal instructions: https://docs.openclaw.ai/install/uninstall");
  }

  if (scopes.has("state") && !scopes.has("workspace") && cleanupPlan) {
    const home = resolveHomeDir();
    if (home && cleanupPlan.workspaceDirs.some((dir) => dir.startsWith(path.resolve(home)))) {
      runtime.log("Tip: workspaces were preserved. Re-run with --workspace to remove them.");
    }
  }
  if (failed) {
    runtime.exit(1);
  }
}
