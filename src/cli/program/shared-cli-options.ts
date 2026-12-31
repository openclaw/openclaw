import { type Command, InvalidArgumentError } from "commander";
import { ALLOWED_LOG_LEVELS, tryParseLogLevel } from "../../logging/levels.js";

export function parseRootLogLevel(value: string): string {
  const parsed = tryParseLogLevel(value);
  if (!parsed) {
    throw new InvalidArgumentError(`Invalid --log-level (use ${ALLOWED_LOG_LEVELS.join("|")})`);
  }
  return parsed;
}

export function configureRootCliOptions(program: Command): Command {
  return program
    .option(
      "--container <name>",
      "Run the CLI inside a running Podman/Docker container named <name> (default: env OPENCLAW_CONTAINER)",
    )
    .option(
      "--dev",
      "Dev profile: isolate state under ~/.openclaw-dev, default gateway port 19001, and shift derived ports (browser/canvas)",
    )
    .option(
      "--profile <name>",
      "Use a named profile (isolates OPENCLAW_STATE_DIR/OPENCLAW_CONFIG_PATH under ~/.openclaw-<name>)",
    )
    .option(
      "--log-level <level>",
      `Global log level override for file + console (${ALLOWED_LOG_LEVELS.join("|")})`,
      parseRootLogLevel,
    )
    .option("--no-color", "Disable ANSI colors", false)
    .helpOption("-h, --help", "Display help for command");
}

export function configureModelsParentOptions(models: Command): Command {
  return models
    .option("--json", "Output JSON (alias for `models status --json`)", false)
    .option("--status-json", "Output JSON (alias for `models status --json`)", false)
    .option("--status-plain", "Plain output (alias for `models status --plain`)", false)
    .option("--agent <id>", "Agent id to inspect (overrides OPENCLAW_AGENT_DIR)");
}

export function configureModelsAuthParentOptions(auth: Command): Command {
  return auth.option("--agent <id>", "Agent id for auth commands");
}

export function configureModelsAuthListOptions(list: Command): Command {
  return list
    .option("--provider <id>", "Filter by provider id")
    .option("--agent <id>", "Agent id (default: configured system agent)")
    .option("--json", "Output JSON", false);
}

export function hasInheritedModelsJsonOutput(models: Command, opts?: { json?: boolean }): boolean {
  return Boolean(opts?.json || models.opts<{ json?: boolean }>().json);
}
