import type { Command } from "commander";
import { detectCurrentSqliteCapabilities, nodeRuntimeFailure } from "../../../node-sqlite.mjs";
import { TRIAGE_EXTERNAL_AGENTS } from "../../commands/triage-handoff.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import { formatErrorMessage as formatError, runCommandWithRuntime } from "../cli-utils.js";
import { listExplicitOptionFlagsExcept } from "../command-options.js";
import { isDoctorMachineOutput } from "../doctor-output-mode.js";
import { formatCliJsonFailure } from "../failure-output.js";
import { formatDocsHelp } from "../help-format.js";
import { exitCliAfterOutput, requestOneShotSettledExitWatchdog } from "../one-shot-exit.js";
import { hasCliProcessScope } from "../runtime-cleanup-scope.js";
import { installCliDoctorSignalExitHandlers } from "../signal-exit-barrier.js";
import type { ProgramContext } from "./context.js";
import { collectOption } from "./helpers.js";
import { setCommandJsonMode } from "./json-mode.js";

const STATE_SQLITE_ALLOWED_OPTION_NAMES = new Set(["stateSqlite", "json"]);
const UPDATE_PHASE_ALLOWED_OPTION_NAMES = new Set([
  "updatePhase",
  "databaseMigrationsOnly",
  "plan",
  "applyPlan",
  "repair",
  "nonInteractive",
  "json",
]);
const CLIENT_CREDENTIALS_ALLOWED_OPTION_NAMES = new Set([
  "clientCredentials",
  "repair",
  "fix",
  "nonInteractive",
  "json",
]);

function exitDoctorError(error: unknown, json: boolean): never {
  if (json) {
    defaultRuntime.writeJson(formatCliJsonFailure(error));
  } else {
    defaultRuntime.error(formatError(error));
  }
  exitCliAfterOutput(defaultRuntime, 2);
}

export function registerMaintenanceCommands(
  program: Command,
  ctx?: Pick<ProgramContext, "doctorDatabasePreflight">,
) {
  const doctor = program
    .command("doctor")
    .description("Health checks + quick fixes for the gateway and channels")
    .addHelpText("after", () => formatDocsHelp("/cli/doctor"))
    .option("--no-workspace-suggestions", "Disable workspace memory system suggestions", true)
    .option("--yes", "Accept defaults without prompting", false)
    .option("--repair", "Apply recommended repairs", false)
    .option("--fix", "Apply recommended repairs (alias for --repair)", false)
    .option(
      "--force",
      "Allow aggressive repair choices (with --fix, preserves service definitions)",
      false,
    )
    .option("--non-interactive", "Run without prompts (safe migrations only)", false)
    .option("--update-phase", "Inspect package-managed update repair support", false)
    .option("--database-migrations-only", "Limit update repair to database migrations", false)
    .option("--plan", "With --update-phase: inspect repair support without changes", false)
    .option("--apply-plan <id>", "With --update-phase: apply a previously verified repair plan")
    .option(
      "--client-credentials [source]",
      "Prepare local client credentials and runtime intent (requires --repair --non-interactive)",
      false,
    )
    .option("--generate-gateway-token", "Generate and configure a gateway token", false)
    .option(
      "--allow-exec",
      "Allow doctor to execute exec SecretRefs while verifying configured secrets",
      false,
    )
    .option(
      "--replace-model <json>",
      "With --fix: explicitly replace model refs using {from,to,accessProgram} (repeatable)",
      collectOption,
      [],
    )
    .option("--deep", "Scan system services for extra gateway installs", false)
    .option("--full-integrity-check", "Run full database integrity checks during migrations", false)
    .option("--lint", "Run read-only health checks and report findings", false)
    .option(
      "--post-upgrade",
      "Emit plugin-compat findings only (machine-readable with --json)",
      false,
    )
    .option(
      "--session-sqlite <mode>",
      "Run session SQLite migration mode (dry-run|import|validate|inspect|compact|restore|recover)",
    )
    .option("--state-sqlite <mode>", "Run shared state SQLite maintenance mode (compact)")
    .option("--session-sqlite-store <path>", "With --session-sqlite: inspect one session store")
    .option("--session-sqlite-agent <id>", "With --session-sqlite: inspect one agent")
    .option(
      "--session-sqlite-all-agents",
      "With --session-sqlite: inspect configured and discovered agent stores",
      false,
    )
    .option(
      "--github-issue",
      "With --session-sqlite recover: prepare and optionally create an openclaw/openclaw issue",
      false,
    )
    .option("--json", "Emit JSON; bare --json runs advisory read-only health checks", false)
    .option(
      "--severity-min <level>",
      "With --lint: drop findings below this severity (info|warning|error)",
    )
    .option("--all", "With --lint: run all registered checks, including opt-in checks", false)
    .option("--skip <id>", "With --lint: skip a specific check id (repeatable)", collectOption, [])
    .option(
      "--only <id>",
      "With --lint: run only the specified check id (repeatable)",
      collectOption,
      [],
    )
    .action(async (opts, command) => {
      if (hasCliProcessScope()) {
        installCliDoctorSignalExitHandlers();
        requestOneShotSettledExitWatchdog();
      }
      if (
        opts.updatePhase === true ||
        opts.databaseMigrationsOnly === true ||
        opts.plan === true ||
        typeof opts.applyPlan === "string"
      ) {
        const valid =
          opts.updatePhase === true &&
          opts.repair === true &&
          opts.nonInteractive === true &&
          opts.json === true &&
          !(opts.plan === true && typeof opts.applyPlan === "string") &&
          listExplicitOptionFlagsExcept(command, UPDATE_PHASE_ALLOWED_OPTION_NAMES).length === 0;
        const reason = !valid
          ? "invalid-options"
          : typeof opts.applyPlan === "string"
            ? "stale-plan"
            : "mutation-surface-unsupported";
        const message = !valid
          ? "Update-phase repair requires --update-phase --repair --non-interactive --json without other Doctor options. Choose at most one of --plan or --apply-plan."
          : reason === "stale-plan"
            ? "This build cannot verify the supplied repair plan. No repairs ran."
            : "This build cannot limit repairs to a verified mutation plan. No repairs ran.";
        if (opts.json === true) {
          defaultRuntime.writeJson({
            schema: "openclaw.doctor.update-phase.v1",
            result: "blocked",
            reason,
            maintenance: { version: 1, direction: "unknown", stores: [], action: "diagnostics" },
            message,
          });
        } else {
          // A passive refusal must not initialize the file-backed console logger.
          process.stderr.write(`${message}\n`);
        }
        // Even version-only schema repair changes directory permissions and sidecars.
        // No plan is issued until the migration owner can enumerate all those writes.
        exitCliAfterOutput(defaultRuntime, valid ? 78 : 2);
      }
      if (
        typeof opts.stateSqlite === "string" &&
        listExplicitOptionFlagsExcept(command, STATE_SQLITE_ALLOWED_OPTION_NAMES).length > 0
      ) {
        return exitDoctorError(
          "doctor shared-state SQLite maintenance can only be combined with --json.",
          opts.json === true,
        );
      }
      if (
        typeof opts.clientCredentials === "string" &&
        opts.clientCredentials !== "macos-identity"
      ) {
        return exitDoctorError(
          "Unknown --client-credentials source; expected macos-identity.",
          opts.json === true,
        );
      }
      if (
        opts.clientCredentials &&
        (!(opts.repair === true || opts.fix === true) || opts.nonInteractive !== true)
      ) {
        return exitDoctorError(
          "doctor --client-credentials requires --repair (or --fix) and --non-interactive.",
          opts.json === true,
        );
      }
      if (
        opts.clientCredentials &&
        listExplicitOptionFlagsExcept(command, CLIENT_CREDENTIALS_ALLOWED_OPTION_NAMES).length > 0
      ) {
        return exitDoctorError(
          "doctor --client-credentials can only be combined with --repair (or --fix), --non-interactive, and --json.",
          opts.json === true,
        );
      }
      if (
        typeof opts.sessionSqlite !== "string" &&
        (typeof opts.sessionSqliteAgent === "string" ||
          opts.githubIssue === true ||
          opts.sessionSqliteAllAgents === true ||
          typeof opts.sessionSqliteStore === "string")
      ) {
        return exitDoctorError(
          "doctor session SQLite options require --session-sqlite. Use `openclaw doctor --session-sqlite dry-run ...`.",
          opts.json === true || (opts.lint === true && !process.stdout.isTTY),
        );
      }
      const jsonImpliesLint =
        opts.json === true &&
        opts.lint !== true &&
        !opts.clientCredentials &&
        opts.postUpgrade !== true &&
        typeof opts.stateSqlite !== "string" &&
        typeof opts.sessionSqlite !== "string";
      const unsupportedNode =
        !process.versions.bun &&
        Boolean(nodeRuntimeFailure(process.versions.node, await detectCurrentSqliteCapabilities()));
      const lintMode =
        opts.lint === true || unsupportedNode ? "--lint" : jsonImpliesLint ? "--json" : undefined;
      const mutationOption =
        opts.repair === true || opts.fix === true || opts.force === true
          ? "--repair, --fix, or --force"
          : opts.yes === true
            ? "--yes"
            : opts.generateGatewayToken === true
              ? "--generate-gateway-token"
              : typeof opts.sessionSqlite === "string"
                ? `--session-sqlite ${opts.sessionSqlite}`
                : undefined;
      if (lintMode && mutationOption) {
        return exitDoctorError(
          `doctor ${lintMode} runs read-only lint checks and cannot be combined with ${mutationOption}.`,
          opts.json === true || !process.stdout.isTTY,
        );
      }
      const stateSqlite = parseDoctorStateSqliteMode(opts.stateSqlite, opts.json === true);
      const sessionSqlite = parseDoctorSessionSqliteMode(opts.sessionSqlite, opts.json === true);
      if (opts.githubIssue === true && sessionSqlite !== "recover") {
        return exitDoctorError(
          "--github-issue requires --session-sqlite recover.",
          opts.json === true,
        );
      }
      // Each handler completes one operation. Reject competing requests before
      // importing a handler so its precedence cannot silently discard another.
      const requestedOperationCount = [
        opts.lint === true,
        opts.postUpgrade === true,
        stateSqlite !== undefined,
        sessionSqlite !== undefined,
        opts.repair === true ||
          opts.fix === true ||
          opts.force === true ||
          opts.generateGatewayToken === true,
      ].filter(Boolean).length;
      if (requestedOperationCount > 1) {
        return exitDoctorError(
          "doctor operations are mutually exclusive: choose one of --lint, --fix/--repair, --post-upgrade, --state-sqlite, or --session-sqlite.",
          opts.json === true || (opts.lint === true && !process.stdout.isTTY),
        );
      }
      if (
        opts.lint !== true &&
        (typeof opts.severityMin === "string" ||
          opts.all === true ||
          (Array.isArray(opts.skip) && opts.skip.length > 0) ||
          (Array.isArray(opts.only) && opts.only.length > 0))
      ) {
        return exitDoctorError(
          "doctor lint options require --lint. Use `openclaw doctor --lint ...`.",
          opts.json === true,
        );
      }
      if (opts.replaceModel.length > 0 && !(opts.fix || opts.repair)) {
        return exitDoctorError(
          "--replace-model requires --fix or --repair; run --lint first to preview affected references.",
          opts.json === true,
        );
      }
      try {
        const modelReplacements = opts.replaceModel.length
          ? (
              await import("../../commands/doctor/shared/model-replacement.js")
            ).parseDoctorModelReplacements(opts.replaceModel)
          : [];
        if (opts.clientCredentials) {
          const { prepareStartupClientCredentials, prepareLegacyMacIdentityCredentials } =
            await import("../../commands/startup-client-credentials.js");
          if (opts.clientCredentials === "macos-identity") {
            await prepareLegacyMacIdentityCredentials(process.env, defaultRuntime);
          } else {
            await prepareStartupClientCredentials({
              env: process.env,
              runtime: defaultRuntime,
              prepareRuntimePins: true,
            });
          }
          if (opts.json === true) {
            defaultRuntime.writeJson({ ok: true });
          }
          exitCliAfterOutput(defaultRuntime, 0);
        }
        if (lintMode) {
          const { runDoctorLintCli } = await import("../../commands/doctor-lint.js");
          const exitCode = await runDoctorLintCli(defaultRuntime, {
            json: Boolean(opts.json),
            severityMin: typeof opts.severityMin === "string" ? opts.severityMin : undefined,
            includeAllChecks: Boolean(opts.all),
            skipIds: Array.isArray(opts.skip) ? opts.skip : [],
            onlyIds: Array.isArray(opts.only) ? opts.only : [],
            allowExec: Boolean(opts.allowExec),
            deep: Boolean(opts.deep),
          });
          exitCliAfterOutput(defaultRuntime, jsonImpliesLint ? 0 : exitCode);
        }
        return await runCommandWithRuntime(defaultRuntime, async () => {
          const { doctorCommand } = await import("../../commands/doctor.js");
          await doctorCommand(
            defaultRuntime,
            {
              watchExitAfterComplete: hasCliProcessScope(),
              ...(modelReplacements.length ? { modelReplacements } : {}),
              workspaceSuggestions: opts.workspaceSuggestions,
              yes: Boolean(opts.yes),
              repair: Boolean(opts.repair) || Boolean(opts.fix),
              force: Boolean(opts.force),
              nonInteractive: Boolean(opts.nonInteractive),
              generateGatewayToken: Boolean(opts.generateGatewayToken),
              allowExec: Boolean(opts.allowExec),
              deep: Boolean(opts.deep),
              ...(opts.fullIntegrityCheck ? { fullIntegrityCheck: true } : {}),
              postUpgrade: Boolean(opts.postUpgrade),
              ...(stateSqlite ? { stateSqlite } : {}),
              ...(sessionSqlite ? { sessionSqlite } : {}),
              ...(typeof opts.sessionSqliteStore === "string"
                ? { sessionSqliteStore: opts.sessionSqliteStore }
                : {}),
              ...(typeof opts.sessionSqliteAgent === "string"
                ? { sessionSqliteAgent: opts.sessionSqliteAgent }
                : {}),
              sessionSqliteAllAgents: Boolean(opts.sessionSqliteAllAgents),
              sessionSqliteGithubIssue: Boolean(opts.githubIssue),
              json: Boolean(opts.json),
            },
            ctx?.doctorDatabasePreflight,
          );
          exitCliAfterOutput(defaultRuntime, 0);
        });
      } catch (error) {
        // Completed reports retain their status and the shared output-drain lifecycle.
        if (error instanceof ExitError || (!lintMode && !opts.json)) {
          throw error;
        }
        if (lintMode && (opts.json === true || !process.stdout.isTTY)) {
          const { formatDoctorLintFailure } = await import("../../commands/doctor-lint-output.js");
          defaultRuntime.writeJson(formatDoctorLintFailure(error));
          exitCliAfterOutput(defaultRuntime, 2);
        }
        exitDoctorError(error, opts.json === true || !process.stdout.isTTY);
      }
    });
  setCommandJsonMode(doctor, "output", isDoctorMachineOutput);

  program
    .command("triage")
    .description("Collect sanitized diagnostics and open a local coding agent for repair")
    .addHelpText("after", () => formatDocsHelp("/cli/triage"))
    .option("--json", "Output sanitized handoff paths, finding counts, and commands as JSON", false)
    .option("--no-export", "Skip the sanitized diagnostics archive")
    .option(
      "--agent <name>",
      `Select a coding agent (${TRIAGE_EXTERNAL_AGENTS.toSorted().join("|")})`,
    )
    .option("--run", "Run one embedded agent turn after verifying model inference", false)
    .option(
      "--non-interactive",
      "Prepare diagnostics without prompting or starting an agent",
      false,
    )
    .option("--update-result <path>", "Include update-failure diagnostics from this JSON artifact")
    .action(async (opts) => {
      // Triage runs Doctor's inspections; a closed terminal must still remove their copies.
      if (hasCliProcessScope()) {
        installCliDoctorSignalExitHandlers();
      }
      if (opts.json === true && opts.run === true) {
        return exitDoctorError("triage --json cannot be combined with --run.", true);
      }
      if (opts.nonInteractive === true && opts.run === true) {
        return exitDoctorError("triage --non-interactive cannot be combined with --run.", false);
      }
      const requestedAgent: unknown = opts.agent;
      const agent = TRIAGE_EXTERNAL_AGENTS.find((name) => name === requestedAgent);
      if (opts.run === true && requestedAgent !== undefined) {
        return exitDoctorError("triage --run cannot be combined with --agent.", opts.json === true);
      }
      if (requestedAgent !== undefined && agent === undefined) {
        return exitDoctorError(
          `Invalid --agent. Use ${TRIAGE_EXTERNAL_AGENTS.toSorted().join(", ")}.`,
          opts.json === true,
        );
      }
      return await runCommandWithRuntime(defaultRuntime, async () => {
        const { triageCommand } = await import("../../commands/triage.js");
        await triageCommand(defaultRuntime, {
          json: opts.json === true,
          noExport: opts.export === false,
          run: opts.run === true,
          ...(opts.nonInteractive === true ? { nonInteractive: true } : {}),
          ...(typeof opts.updateResult === "string" ? { updateResult: opts.updateResult } : {}),
          ...(agent ? { agent } : {}),
        });
      });
    });

  program
    .command("dashboard")
    .description("Open the Control UI with your current token")
    .addHelpText("after", () => formatDocsHelp("/cli/dashboard"))
    .option("--no-open", "Print URL but do not launch a browser")
    .option("--json", "Output dashboard connection details as JSON", false)
    .option("--yes", "Start/install the gateway without prompting when needed", false)
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { dashboardCommand } = await import("../../commands/dashboard.js");
        await dashboardCommand(defaultRuntime, {
          json: Boolean(opts.json),
          noOpen: opts.open === false,
          yes: Boolean(opts.yes),
        });
      });
    });

  program
    .command("reset")
    .description("Reset local config/state (keeps the CLI installed)")
    .addHelpText("after", () => formatDocsHelp("/cli/reset"))
    .option("--scope <scope>", "config|config+creds+sessions|full (default: interactive prompt)")
    .option("--yes", "Skip confirmation prompts", false)
    .option("--non-interactive", "Disable prompts (requires --scope + --yes)", false)
    .option("--dry-run", "Print actions without removing files", false)
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { resetCommand } = await import("../../commands/reset.js");
        await resetCommand(defaultRuntime, opts);
      });
    });

  program
    .command("uninstall")
    .description("Uninstall the gateway service + local data")
    .addHelpText("after", () => formatDocsHelp("/cli/uninstall"))
    .option("--service", "Remove the gateway service", false)
    .option("--state", "Remove state + config", false)
    .option("--workspace", "Remove workspace dirs", false)
    .option("--app", "Remove the macOS app", false)
    .option("--all", "Remove service + state + workspace + app", false)
    .option("--yes", "Skip confirmation prompts", false)
    .option("--non-interactive", "Disable prompts (requires --yes)", false)
    .option("--dry-run", "Print actions without removing files", false)
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { uninstallCommand } = await import("../../commands/uninstall.js");
        await uninstallCommand(defaultRuntime, opts);
      });
    });
}

function parseDoctorStateSqliteMode(value: unknown, json: boolean): "compact" | undefined {
  if (value === undefined || value === "compact") {
    return value;
  }
  return exitDoctorError("Invalid --state-sqlite mode. Use compact.", json);
}

function parseDoctorSessionSqliteMode(
  value: unknown,
  json: boolean,
): "dry-run" | "import" | "validate" | "inspect" | "compact" | "restore" | "recover" | undefined {
  if (
    value === undefined ||
    value === "dry-run" ||
    value === "import" ||
    value === "validate" ||
    value === "inspect" ||
    value === "compact" ||
    value === "restore" ||
    value === "recover"
  ) {
    return value;
  }
  return exitDoctorError(
    "Invalid --session-sqlite mode. Use dry-run, import, validate, inspect, compact, restore, or recover.",
    json,
  );
}
