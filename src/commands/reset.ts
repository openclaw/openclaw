// Stop managed Gateway services before deleting broader state.
import { cancel, confirm, isCancel } from "@clack/prompts";
import { selectStyled } from "../../packages/terminal-core/src/prompt-select-styled.js";
import {
  stylePromptMessage,
  stylePromptTitle,
} from "../../packages/terminal-core/src/prompt-style.js";
import { formatCliCommand } from "../cli/command-format.js";
import { readSourceConfigBestEffort, resolveConfigPath } from "../config/config.js";
import { resolveConfiguredAgentDatabaseCandidatePaths } from "../config/sessions/targets.js";
import { createNewerSqliteSchemaVersionError } from "../infra/sqlite-user-version.js";
import type { RuntimeEnv } from "../runtime.js";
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

  if (interactive && !opts.yes) {
    const ok = await confirm({
      message: stylePromptMessage(`Proceed with ${scope} reset?`),
    });
    if (isCancel(ok) || !ok) {
      cancel(stylePromptTitle("Reset cancelled.") ?? "Reset cancelled.");
      runtime.exit(0);
      return;
    }
  }

  const dryRun = Boolean(opts.dryRun);
  if (scope === "config") {
    const configPath = resolveConfigPath();
    if (!(await removePath(configPath, runtime, { dryRun, label: configPath })).ok) {
      runtime.error("Reset incomplete. Resolve the removal error above, then retry reset.");
      runtime.exit(1);
    }
    return;
  }

  runtime.log(`Recommended first: ${formatCliCommand("openclaw backup create")}`);
  if (scope === "config+creds+sessions" && !dryRun) {
    const { preflightOpenClawDatabaseSchemas } =
      await import("../state/openclaw-database-preflight.js");
    const env = process.env;
    const { incompatible } = await preflightOpenClawDatabaseSchemas(
      {
        env,
        preserveSourceArtifacts: true,
        configuredAgentDatabaseCandidatePaths: resolveConfiguredAgentDatabaseCandidatePaths(
          await readSourceConfigBestEffort(),
          { env },
        ),
      },
      "runtime",
    );
    const [database] = incompatible;
    if (database) {
      runtime.error(
        createNewerSqliteSchemaVersionError(
          `OpenClaw ${database.kind} database`,
          database.path,
          database.foundVersion,
          database.supportedVersion,
          database.writerAppVersion,
        ).message,
      );
      runtime.exit(1);
      return;
    }
  }
  if (dryRun) {
    runtime.log("[dry-run] stop gateway service");
  } else if (!(await stopGatewayForCleanup(runtime, "reset"))) {
    runtime.exit(1);
    return;
  }

  const cleanupPlan = dryRun
    ? await resolveCleanupPlanForDryRun()
    : await resolveCleanupPlanForRemoval(runtime);
  if (!cleanupPlan) {
    runtime.exit(1);
    return;
  }
  let failed = false;
  if (scope === "config+creds+sessions") {
    try {
      failed = !(await removeConfigCredentialsAndSessions(cleanupPlan, runtime, { dryRun }));
    } catch (error) {
      runtime.error(error instanceof Error ? error.message : String(error));
      runtime.exit(1);
      return;
    }
  }

  if (scope === "full") {
    const stateRemoved = await removeStateAndLinkedPaths(cleanupPlan, runtime, { dryRun });
    const workspaceFailures = await removeWorkspaceDirs(cleanupPlan.workspaceDirs, runtime, {
      dryRun,
      removeStateRows: !stateRemoved,
    });
    failed = !stateRemoved || workspaceFailures.length > 0;
  }
  if (failed) {
    runtime.error("Reset incomplete. Resolve the cleanup errors above, then retry reset.");
    runtime.exit(1);
    return;
  }
  runtime.log(`Next: ${formatCliCommand("openclaw onboard --install-daemon")}`);
}
