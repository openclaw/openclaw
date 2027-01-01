import { cancel, confirm, isCancel } from "@clack/prompts";
import { selectStyled } from "../../packages/terminal-core/src/prompt-select-styled.js";
import {
  stylePromptMessage,
  stylePromptTitle,
} from "../../packages/terminal-core/src/prompt-style.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import { readSourceConfigBestEffort, resolveConfigPath } from "../config/config.js";
import { resolveConfiguredAgentDatabaseCandidatePaths } from "../config/sessions/targets.js";
import type { RuntimeEnv } from "../runtime.js";
import type { IncompatibleOpenClawDatabase } from "../state/openclaw-database-preflight.types.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { resolveCleanupPlanForDryRun, resolveCleanupPlanForRemoval } from "./cleanup-plan.js";
import { stopGatewayForCleanup } from "./cleanup-service.js";
import {
  removeConfigCredentialsAndSessions,
  removePath,
  removeStateAndLinkedPaths,
  removeWorkspaceDirs,
} from "./cleanup-utils.js";

type ResetScope = "config" | "config+creds+sessions" | "full";

type ResetOptions = {
  scope?: ResetScope;
  yes?: boolean;
  allowPartial?: boolean;
  nonInteractive?: boolean;
  dryRun?: boolean;
};

export async function resetCommand(runtime: RuntimeEnv, opts: ResetOptions) {
  const interactive = !opts.nonInteractive;
  if (!interactive && !opts.yes) {
    runtime.error("Non-interactive mode requires --yes.");
    runtime.exit(1);
    return;
  }

  let scope = opts.scope;
  if (!scope) {
    if (!interactive) {
      runtime.error("Non-interactive mode requires --scope.");
      runtime.exit(1);
      return;
    }
    if (!process.stdin.isTTY) {
      runtime.error(
        `Reset needs a terminal to choose a scope. To preview just the config file, run ${formatCliCommand("openclaw reset --scope config --dry-run")}.`,
      );
      runtime.exit(1);
      return;
    }
    const selection = await selectStyled<ResetScope>({
      message: "Reset scope",
      options: [
        {
          value: "config",
          label: "Config only",
          hint: "openclaw.json",
        },
        {
          value: "config+creds+sessions",
          label: "Config + credentials + sessions",
          hint: "keeps workspace + auth profiles",
        },
        {
          value: "full",
          label: "Full reset",
          hint: "state dir + workspace",
        },
      ],
      initialValue: "config+creds+sessions",
    });
    if (typeof selection === "symbol") {
      cancel(stylePromptTitle("Reset cancelled.") ?? "Reset cancelled.");
      runtime.exit(0);
      return;
    }
    scope = selection;
  }

  if (!["config", "config+creds+sessions", "full"].includes(scope)) {
    runtime.error('Invalid --scope. Expected "config", "config+creds+sessions", or "full".');
    runtime.exit(1);
    return;
  }

  const dryRun = Boolean(opts.dryRun);
  const previewPlan =
    dryRun && scope !== "config" ? await resolveCleanupPlanForDryRun(runtime) : undefined;
  const agentDatabasePaths: string[] = [];
  let registryAvailable = false;
  let skipped: IncompatibleOpenClawDatabase[] = [];
  if (scope === "config+creds+sessions") {
    const { preflightOpenClawDatabaseSchemas } =
      await import("../state/openclaw-database-preflight.js");
    const { inspectDatabaseCandidatePresence } =
      await import("../state/openclaw-database-preflight-targets.js");
    const env = previewPlan?.env ?? process.env;
    const configuredAgentDatabaseCandidatePaths = resolveConfiguredAgentDatabaseCandidatePaths(
      previewPlan?.cfg ?? (await readSourceConfigBestEffort()),
      { env },
    );
    agentDatabasePaths.push(...configuredAgentDatabaseCandidatePaths);
    const stateDatabase = inspectDatabaseCandidatePresence(resolveOpenClawStateSqlitePath(env));
    const schemas = await preflightOpenClawDatabaseSchemas(
      {
        env,
        preserveSourceArtifacts: true,
        configuredAgentDatabaseCandidatePaths,
        onRegisteredAgentDatabases: (targets) => {
          registryAvailable = stateDatabase.status === "present";
          agentDatabasePaths.push(...targets.map(({ path }) => path));
        },
      },
      "runtime",
    );
    for (const refusal of schemas.agentRefusals ?? []) {
      agentDatabasePaths.push(...refusal.paths);
    }
    skipped = schemas.incompatible;
  }
  const confirmPartial = skipped.length > 0 && !dryRun && !opts.allowPartial;
  if (confirmPartial && (!interactive || !process.stdin.isTTY || !process.stdout.isTTY)) {
    runtime.error("Nothing was reset. To accept the partial reset, pass --allow-partial.");
    runtime.exit(1);
    return;
  }

  if (confirmPartial || (interactive && !opts.yes && !dryRun)) {
    if (!process.stdin.isTTY) {
      runtime.error(
        `Reset needs a terminal to confirm removal. Preview with ${formatCliCommand(`openclaw reset --scope ${scope} --dry-run`)}.`,
      );
      runtime.exit(1);
      return;
    }
    const ok = await confirm(
      confirmPartial
        ? {
            message: stylePromptMessage(
              "You're on an older version, so this may lead to a partial reset. Do you want to continue?",
            ),
            active: "Continue",
            inactive: "Cancel",
            initialValue: false,
          }
        : { message: stylePromptMessage(`Proceed with ${scope} reset?`) },
    );
    if (isCancel(ok) || !ok) {
      cancel(stylePromptTitle("Reset cancelled.") ?? "Reset cancelled.");
      runtime.exit(0);
      return;
    }
  }

  if (scope === "config") {
    const configPath = resolveConfigPath();
    if (!(await removePath(configPath, runtime, { dryRun, configFile: true })).ok) {
      runtime.error("Reset incomplete. Resolve the removal error above, then retry reset.");
      runtime.exit(1);
    }
    return;
  }

  for (const db of skipped) {
    runtime.log(
      terminalText`Skipping ${db.path} (schema ${db.foundVersion}; this build supports ${db.supportedVersion}).`,
    );
  }
  runtime.log(`Recommended first: ${formatCliCommand("openclaw backup create")}`);
  if (dryRun) {
    runtime.log("[dry-run] stop gateway service");
  } else if (!(await stopGatewayForCleanup(runtime, "reset"))) {
    runtime.exit(1);
    return;
  }

  const cleanupPlan = previewPlan ?? (await resolveCleanupPlanForRemoval(runtime));
  if (!cleanupPlan) {
    runtime.exit(1);
    return;
  }
  let failed = false;
  if (scope === "config+creds+sessions") {
    try {
      failed = !(await removeConfigCredentialsAndSessions(cleanupPlan, runtime, {
        dryRun,
        skipped,
        agentDatabasePaths,
        registryAvailable,
      }));
    } catch (error) {
      runtime.error(error instanceof Error ? error.message : String(error));
      runtime.exit(1);
      return;
    }
  }

  if (scope === "full") {
    const stateRemoved = await removeStateAndLinkedPaths(cleanupPlan, runtime, {
      dryRun,
      preserveInstallation: "cli",
    });
    const workspaceFailures = await removeWorkspaceDirs(cleanupPlan.workspaceDirs, runtime, {
      dryRun,
      removeStateRows: !stateRemoved,
      env: cleanupPlan.env,
    });
    failed = !stateRemoved || workspaceFailures.length > 0;
  }
  if (failed) {
    runtime.error("Reset incomplete. Resolve the cleanup errors above, then retry reset.");
    runtime.exit(1);
    return;
  }
  if (skipped.length) {
    runtime.log(
      dryRun
        ? "[dry-run] Partial reset only; nothing was removed."
        : "Partial reset complete. The skipped session history was kept.",
    );
    return;
  }
  runtime.log(`Next: ${formatCliCommand("openclaw onboard --install-daemon")}`);
}
