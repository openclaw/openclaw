import { readdir } from "node:fs/promises";
import type { Command } from "commander";
import { detectCurrentSqliteCapabilities, nodeRuntimeFailure } from "../../../node-sqlite.mjs";
import { TRIAGE_EXTERNAL_AGENTS } from "../../commands/triage-handoff.js";
import { resolveConfigPath, resolveLegacyStateDirs, resolveStateDir } from "../../config/paths.js";
import { isTruthyEnvValue } from "../../infra/env.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { pathMayExistSync } from "../../infra/path-existence.js";
import { resolveLegacyProfileMigrationExceptions } from "../../infra/state-migrations.profile-scope.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import { formatErrorMessage as formatError, runCommandWithRuntime } from "../cli-utils.js";
import { formatCliCommand } from "../command-format.js";
import { listExplicitOptionFlagsExcept } from "../command-options.js";
import { isDoctorMachineOutput } from "../doctor-output-mode.js";
import { formatCliJsonFailure } from "../failure-output.js";
import { formatDocsHelp } from "../help-format.js";
import { exitCliAfterOutput, requestOneShotSettledExitWatchdog } from "../one-shot-exit.js";
import { hasCliProcessScope } from "../runtime-cleanup-scope.js";
import { installCliDoctorSignalExitHandlers } from "../signal-exit-barrier.js";
import type { ProgramContext } from "./context.js";
import { DASHBOARD_COMMAND_DESCRIPTION } from "./core-command-descriptors.js";
import { collectOption } from "./helpers.js";
import { setCommandJsonMode } from "./json-mode.js";

const STATE_SQLITE_ALLOWED_OPTION_NAMES = new Set(["stateSqlite", "json"]);
const CLIENT_CREDENTIALS_ALLOWED_OPTION_NAMES = new Set([
  "clientCredentials",
  "repair",
  "fix",
  "nonInteractive",
  "json",
]);

async function isFreshDoctorInstall(): Promise<boolean> {
  if (pathMayExistSync(resolveConfigPath())) {
    return false;
  }
  const { profileWorkspace } = resolveLegacyProfileMigrationExceptions({});
  const legacyPaths = profileWorkspace ? [profileWorkspace] : resolveLegacyStateDirs();
  if (legacyPaths.some(pathMayExistSync)) {
    return false;
  }
  try {
    const entries = await readdir(resolveStateDir());
    return entries.every((name) => ["bin", "logs", "tools"].includes(name));
  } catch (error) {
    return hasErrnoCode(error, "ENOENT");
  }
}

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
      "--externally-managed",
      "Repair offline runtime state without changing deployment-owned config or services",
      false,
    )
    .option(
      "--force",
      "Allow aggressive repair choices (with --fix, preserves service definitions)",
      false,
    )
    .option("--non-interactive", "Run without prompts (safe migrations only)", false)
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
      if (opts.externallyManaged === true && !(opts.repair === true || opts.fix === true)) {
        return exitDoctorError(
          "doctor --externally-managed requires --fix or --repair.",
          opts.json === true,
        );
      }
      if (opts.externallyManaged === true && opts.nonInteractive !== true) {
        return exitDoctorError(
          "doctor --externally-managed requires --non-interactive because the deployment controller owns repair approval.",
          opts.json === true,
        );
      }
      if (
        opts.externallyManaged === true &&
        (opts.force === true || opts.yes === true || opts.generateGatewayToken === true)
      ) {
        return exitDoctorError(
          "doctor --externally-managed cannot be combined with --force, --yes, or --generate-gateway-token.",
          opts.json === true,
        );
      }
      const jsonImpliesLint =
        opts.json === true &&
        opts.externallyManaged !== true &&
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
        if (
          (opts.fix || opts.repair) &&
          isTruthyEnvValue(process.env.OPENCLAW_UPDATE_IN_PROGRESS)
        ) {
          const { waitForServiceRepairState } =
            await import("../daemon-cli/service-start-maintenance.js");
          await waitForServiceRepairState();
        }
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
        if (
          listExplicitOptionFlagsExcept(command, new Set()).length === 0 &&
          (await isFreshDoctorInstall())
        ) {
          defaultRuntime.log(`Run \`${formatCliCommand("openclaw onboard")}\` to set up OpenClaw.`);
          exitCliAfterOutput(defaultRuntime, 0);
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
              externallyManaged: Boolean(opts.externallyManaged),
              force: Boolean(opts.force),
              nonInteractive: Boolean(opts.nonInteractive),
              generateGatewayToken: Boolean(opts.generateGatewayToken),
              allowExec: Boolean(opts.allowExec),
              deep: Boolean(opts.deep),
              // An update's post-install Doctor child is automatic: it never scans live state.
              ...(process.env.OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH?.trim()
                ? {}
                : { integrityCheck: opts.fullIntegrityCheck ? "full" : "quick" }),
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
    .description(DASHBOARD_COMMAND_DESCRIPTION)
    .addHelpText("after", () => formatDocsHelp("/cli/dashboard"))
    .option("--no-open", "Print URL but do not launch a browser")
    .option("--json", "Output dashboard connection details as JSON", false)
    .option("--browser-only", "Omit shared Gateway credentials from JSON (requires --json)", false)
    .option("--yes", "Start/install the gateway without prompting when needed", false)
    .action(async (opts) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { dashboardCommand } = await import("../../commands/dashboard.js");
        await dashboardCommand(defaultRuntime, {
          json: Boolean(opts.json),
          browserOnly: Boolean(opts.browserOnly),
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
    .option("--yes", "Skip the ordinary reset confirmation", false)
    .option("--allow-partial", "Accept a combined reset that skips newer databases", false)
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
