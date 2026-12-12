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
  MemoryPromoteExplainOptions,
  MemorySearchCommandOptions,
} from "./cli.types.js";
import { configureMemoryCoreDreamingState } from "./dreaming-state.js";
import type { MemoryCoreRuntimeHost } from "./memory/runtime-host.js";
import type { MemorySessionBackfillOptions } from "./session-backfill-contract.js";
import {
  DEFAULT_PROMOTION_MIN_RECALL_COUNT,
  DEFAULT_PROMOTION_MIN_SCORE,
  DEFAULT_PROMOTION_MIN_UNIQUE_QUERIES,
} from "./short-term-promotion-types.js";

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
    configureMemoryCoreDreamingState(hostOptions.openKeyedStore);
  }
  const lazyAction =
    (
      name:
        | "runMemoryStatus"
        | "runMemoryIndex"
        | "runMemoryReset"
        | "runMemoryPromote"
        | "runMemoryRemHarness"
        | "runMemoryRemBackfill",
    ) =>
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
            `openclaw memory promote --limit 10 --min-score ${DEFAULT_PROMOTION_MIN_SCORE}`,
            "Review weighted short-term candidates for long-term memory.",
          ],
          [
            "openclaw memory promote --apply",
            "Append top-ranked short-term candidates into MEMORY.md.",
          ],
          [
            'openclaw memory promote-explain "router vlan"',
            "Explain why a specific candidate would or would not promote.",
          ],
          [
            "openclaw memory rem-harness --json",
            "Preview REM reflections, candidate truths, and deep promotion output.",
          ],
          [
            "openclaw memory rem-backfill --path ./memory",
            "Write grounded historical REM entries into DREAMS.md for UI review.",
          ],
          [
            "openclaw memory rem-backfill --path ./memory --stage-short-term",
            "Also seed durable grounded candidates into the live short-term promotion store.",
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
    .option(
      "--channel <id>",
      "Channel plugin ID across accounts (requires --chat-type)",
      collectMemoryCliValues,
      [],
    )
    .option(
      "--chat-type <type>",
      "Recorded chat type: direct, group, or channel (requires --channel)",
      collectMemoryCliValues,
      [],
    )
    .option("--since <date>", "Only include sessions observed on or after this date")
    .option("--dry-run", "Report everything that would be deleted without writing", false)
    .option("--json", "Print the complete machine-readable deletion report")
    .action(
      async ({
        channel,
        chatType,
        ...opts
      }: MemoryForgetCommandOptions & { channel: string[]; chatType: string[] }) => {
        const otherSelectors =
          opts.session?.length || opts.hookSource?.length || opts.participant?.length;
        if (channel.length || chatType.length) {
          const id = channel[0]?.trim();
          const type = chatType[0];
          if (!id || channel.length !== 1 || chatType.length !== 1) {
            throw new Error("Specify --channel and --chat-type together, exactly once.");
          }
          if (type !== "direct" && type !== "group" && type !== "channel") {
            throw new Error("--chat-type must be direct, group, or channel.");
          }
          if (otherSelectors) {
            throw new Error(
              "--channel and --chat-type cannot be combined with --session, --hook-source, or --participant.",
            );
          }
          opts.channelScope = { channel: id, chatType: type };
        } else if (!otherSelectors) {
          throw new Error(
            "Memory forget requires --session, --hook-source, --participant, or both --channel and --chat-type.",
          );
        }
        await runMemoryCliCommand(async () => {
          const runtime = await import("./cli.runtime.js");
          await runtime.runMemoryForget(opts);
        });
      },
    );

  agentCommand("promote", "Rank short-term recalls and optionally append top entries to MEMORY.md")
    .option("--limit <n>", "Max candidates", memoryCliNumberOption("--limit", "positive integer"))
    .option(
      "--min-score <n>",
      `Minimum weighted score (default: ${DEFAULT_PROMOTION_MIN_SCORE})`,
      memoryCliNumberOption("--min-score", "finite number"),
    )
    .option(
      "--min-recall-count <n>",
      `Minimum recall count (default: ${DEFAULT_PROMOTION_MIN_RECALL_COUNT})`,
      memoryCliNumberOption("--min-recall-count", "non-negative integer"),
    )
    .option(
      "--min-unique-queries <n>",
      `Minimum distinct query count (default: ${DEFAULT_PROMOTION_MIN_UNIQUE_QUERIES})`,
      memoryCliNumberOption("--min-unique-queries", "non-negative integer"),
    )
    .option("--apply", "Append selected candidates to MEMORY.md", false)
    .option("--include-promoted", "Include already promoted candidates", false)
    .option("--json", "Print JSON")
    .action(lazyAction("runMemoryPromote"));

  memory
    .command("promote-explain")
    .description("Explain a specific promotion candidate and its score breakdown")
    .argument("<selector>", "Candidate key, path fragment, or snippet fragment")
    .option("--agent <id>", "Agent id (default: default agent)")
    .option("--include-promoted", "Include already promoted candidates", false)
    .option("--json", "Print JSON")
    .action(async (selectorArg: string | undefined, opts: MemoryPromoteExplainOptions) => {
      const selector = selectorArg?.trim();
      if (!selector) {
        throw new Error("Memory promote-explain requires a non-empty selector.");
      }
      await runMemoryCliCommand(async () => {
        const runtime = await import("./cli.runtime.js");
        await runtime.runMemoryPromoteExplain(selector, opts, hostOptions);
      });
    });

  agentCommand(
    "rem-harness",
    "Preview REM reflections, candidate truths, and deep promotions without writing",
  )
    .option("--path <file-or-dir>", "Seed the harness from historical daily memory file(s)")
    .option("--grounded", "Also render a grounded day-level REM preview")
    .option("--include-promoted", "Include already promoted deep candidates", false)
    .option("--json", "Print JSON")
    .action(lazyAction("runMemoryRemHarness"));

  agentCommand(
    "rem-backfill",
    "Write grounded historical REM summaries into DREAMS.md for UI review",
  )
    .option("--path <file-or-dir>", "Historical daily memory file(s) or directory")
    .option("--rollback", "Remove previously written grounded REM backfill entries", false)
    .option(
      "--stage-short-term",
      "Also seed grounded durable candidates into the short-term promotion store",
      false,
    )
    .option(
      "--rollback-short-term",
      "Remove previously seeded grounded short-term candidates",
      false,
    )
    .option("--json", "Print JSON")
    .action(lazyAction("runMemoryRemBackfill"));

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
