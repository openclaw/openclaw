import type { Command } from "commander";
import { runWithLocalStateOwner } from "openclaw/plugin-sdk/cli-state-owner";
import {
  formatDocsLink,
  formatHelpExamples,
  theme,
} from "openclaw/plugin-sdk/memory-core-host-runtime-cli";
import {
  parseStrictNonNegativeInteger,
  parseStrictPositiveInteger,
} from "openclaw/plugin-sdk/number-runtime";
import type {
  MemoryCommandOptions,
  MemoryForgetCommandOptions,
  MemorySearchCommandOptions,
} from "./cli.types.js";
import { configureMemoryCoreState } from "./memory-state.js";
import type { MemoryCoreRuntimeHost } from "./memory/runtime-host.js";
import type { MemorySessionBackfillOptions } from "./session-backfill-contract.js";

const DECIMAL_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const DEFAULT_SESSION_BACKFILL_LIMIT_DAYS = 92;

function memoryCliNumberOption(
  flag: string,
  kind: "finite number" | "positive integer" | "non-negative integer",
): (value: string) => number {
  return (value) => {
    const parsed =
      kind === "positive integer"
        ? parseStrictPositiveInteger(value)
        : kind === "non-negative integer"
          ? parseStrictNonNegativeInteger(value)
          : DECIMAL_NUMBER_RE.test(value.trim())
            ? Number(value.trim())
            : undefined;
    if (parsed === undefined || !Number.isFinite(parsed)) {
      // Commander recognizes parser failures by code; keep its import type-only.
      throw Object.assign(new Error(`${flag} must be a ${kind}.`), {
        name: "InvalidArgumentError",
        code: "commander.invalidArgument",
        exitCode: 1,
      });
    }
    return parsed;
  };
}

function collectMemoryCliValues(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function runMemoryCliCommand(run: () => Promise<void>): Promise<void> {
  // Search and diagnostics can initialize stores or record recalls too.
  return runWithLocalStateOwner({
    method: "memory.cli",
    params: {},
    target: "memory stores",
    databaseEngine: "configured",
    onForeignOwner: "refuse",
    runLocal: run,
  });
}

export function registerMemoryCli(program: Command, hostOptions?: MemoryCoreRuntimeHost) {
  if (hostOptions?.openKeyedStore) {
    configureMemoryCoreState(hostOptions.openKeyedStore);
  }
  const lazyAction =
    (name: "runMemoryStatus" | "runMemoryIndex" | "runMemoryReset") =>
    async (opts: MemoryCommandOptions) => {
      await runMemoryCliCommand(async () => {
        const runtime = await import("./cli.runtime.js");
        await runtime[name](opts, hostOptions);
      });
    };
  const memory = program
    .command("memory")
    .description("Search, inspect, and reindex memory files")
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["openclaw memory status", "Show index and provider status."],
          [
            "openclaw memory status --fix",
            "Repair stale recall locks and normalize promotion metadata.",
          ],
          ["openclaw memory status --deep", "Check embedding provider readiness."],
          ["openclaw memory index --force", "Force a full reindex."],
          ['openclaw memory search "meeting notes"', "Quick search using positional query."],
          [
            'openclaw memory search --query "deployment" --max-results 20',
            "Limit results for focused troubleshooting.",
          ],
          [
            "openclaw memory forget --hook-source gmail --dry-run",
            "Preview deletion of memories derived from matching sessions.",
          ],
          [
            "openclaw memory session-backfill --agent main --from 2026-01-01",
            "Preview trusted candidates from retained session history.",
          ],
          ["openclaw memory status --json", "Output machine-readable JSON (good for scripts)."],
        ])}\n\n${theme.muted("Docs:")} ${formatDocsLink("/cli/memory", "docs.openclaw.ai/cli/memory")}\n`,
    );

  const agentCommand = (name: string, description: string, allAgents = false) =>
    memory
      .command(name)
      .description(description)
      .option(
        "--agent <id>",
        allAgents
          ? "Agent id (default: all configured agents)"
          : "Agent id (default: default agent)",
      );

  agentCommand("status", "Show memory search index status", true)
    .option("--json", "Print JSON")
    .option("--deep", "Check embedding provider availability")
    .option("--index", "Reindex if dirty (implies --deep)")
    .option("--fix", "Repair stale recall locks and normalize promotion metadata")
    .option("--verbose", "Verbose logging", false)
    .action(lazyAction("runMemoryStatus"));

  agentCommand("index", "Reindex memory files", true)
    .option("--force", "Force full reindex", false)
    .option("--verbose", "Verbose logging", false)
    .action(lazyAction("runMemoryIndex"));

  agentCommand(
    "reset",
    "Clear the derived memory index and embedding cache without deleting sessions",
    true,
  )
    .option("--yes", "Skip confirmation", false)
    .action(lazyAction("runMemoryReset"));

  memory
    .command("search")
    .description("Search memory files")
    .argument("[query]", "Search query")
    .option("--query <text>", "Search query (alternative to positional argument)")
    .option("--agent <id>", "Agent id (default: default agent)")
    .option(
      "--max-results <n>",
      "Max results",
      memoryCliNumberOption("--max-results", "positive integer"),
    )
    .option(
      "--min-score <n>",
      "Minimum score",
      memoryCliNumberOption("--min-score", "finite number"),
    )
    .option("--json", "Print JSON")
    .action(async (queryArg: string | undefined, opts: MemorySearchCommandOptions) => {
      const query = opts.query ?? queryArg;
      if (!query?.trim()) {
        throw new Error("Missing search query. Provide a positional query or use --query <text>.");
      }
      const { runMemorySearchWithOwner } = await import("./cli-search-owner.runtime.js");
      await runMemorySearchWithOwner(query, opts, hostOptions);
    });

  agentCommand("forget", "Delete memories and derived artifacts from selected sessions")
    .option(
      "--session <id-or-key>",
      "Source session ID or key (repeatable)",
      collectMemoryCliValues,
      [],
    )
    .option(
      "--hook-source <source>",
      "External-content hook source (repeatable)",
      collectMemoryCliValues,
      [],
    )
    .option(
      "--participant <actor-id>",
      "Session participant actor ID (repeatable)",
      collectMemoryCliValues,
      [],
    )
    .option("--since <date>", "Only include sessions observed on or after this date")
    .option("--dry-run", "Report everything that would be deleted without writing", false)
    .option("--json", "Print the complete machine-readable deletion report")
    .action(async (opts: MemoryForgetCommandOptions) => {
      if (!opts.session?.length && !opts.hookSource?.length && !opts.participant?.length) {
        throw new Error(
          "Memory forget requires --session <id-or-key>, --hook-source <source>, or --participant <actor-id>.",
        );
      }
      await runMemoryCliCommand(async () => {
        const runtime = await import("./cli.runtime.js");
        await runtime.runMemoryForget(opts);
      });
    });

  agentCommand("session-backfill", "Distill retained session history into staged memory candidates")
    .option("--from <YYYY-MM-DD>", "Oldest transcript day to include")
    .option("--to <YYYY-MM-DD>", "Newest transcript day to include")
    .option(
      "--limit-days <n>",
      `Maximum unprocessed days (default: ${DEFAULT_SESSION_BACKFILL_LIMIT_DAYS})`,
      memoryCliNumberOption("--limit-days", "positive integer"),
      DEFAULT_SESSION_BACKFILL_LIMIT_DAYS,
    )
    .option("--rem", "Write grounded per-day REM previews to DREAMS.md", false)
    .option("--apply", "Stage candidates and write DREAMS.md diary entries", false)
    .option(
      "--rollback",
      "Remove all grounded backfill candidates and shared backfill diary entries",
      false,
    )
    .option(
      "--archive-files <path...>",
      "Also inspect foreign transcript archive files conservatively",
    )
    .option("--json", "Print JSON")
    .action(async (opts: MemorySessionBackfillOptions) => {
      const { runMemorySessionBackfillCli } = await import("./cli-session-backfill.js");
      await runMemorySessionBackfillCli(opts, hostOptions);
    });

  memory.action(() => {
    memory.outputHelp();
    process.exitCode = 0;
  });
}
