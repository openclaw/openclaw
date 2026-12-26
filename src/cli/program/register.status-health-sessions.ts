import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import type { Command } from "commander";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import type { sessionsCommand } from "../../commands/sessions.js";
import { setVerbose } from "../../globals.js";
import { defaultRuntime } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { runCommandWithRuntime } from "../cli-utils.js";
import { throwExpectedCliError } from "../expected-cli-error.js";
import { formatDocsHelp, formatHelpExamples } from "../help-format.js";
import { parseOptionalPositiveInteger } from "../parse-positive-integer.js";
import type { SessionsImportOptions } from "../sessions-import.js";

type SessionsListCliOptions = Omit<Parameters<typeof sessionsCommand>[0], "limit"> & {
  verbose?: boolean;
  limit?: string;
};

const SESSIONS_PARENT_OPTION_FLAGS = {
  json: "--json",
  statusOnly: "--status-only",
  verbose: "--verbose",
  store: "--store",
  agent: "--agent",
  allAgents: "--all-agents",
  active: "--active",
  limit: "--limit",
} satisfies Record<keyof SessionsListCliOptions, string>;

function rejectUnsupportedSessionsParentOptions(
  subcommand: string,
  parentOpts: SessionsListCliOptions | undefined,
  unsupportedOptions: readonly (keyof SessionsListCliOptions)[],
  reason: string,
): void {
  const unsupportedFlags = unsupportedOptions
    .filter((option) => {
      const value = parentOpts?.[option];
      return typeof value === "boolean" ? value : value !== undefined;
    })
    .map((option) => SESSIONS_PARENT_OPTION_FLAGS[option]);
  if (unsupportedFlags.length === 0) {
    return;
  }
  const plural = unsupportedFlags.length > 1 ? "options" : "option";
  throwExpectedCliError(
    `\`sessions ${subcommand}\` does not support the parent \`sessions\` ${plural} ${unsupportedFlags.join(", ")}; ${reason}.`,
  );
}

function addSessionsListOptions(command: Command): Command {
  return command
    .option("--json", "Output as JSON", false)
    .option(
      "--status-only",
      "List agent IDs, session keys, and stored statuses only (requires --json)",
    )
    .option("--verbose", "Verbose logging", false)
    .option("--store <path>", "Legacy session store selector path")
    .option("--agent <id>", "Agent id to inspect (required for multiple explicit agents)")
    .option("--all-agents", "Aggregate sessions across all configured agents", false)
    .option("--active <minutes>", "Only show sessions updated within the past N minutes")
    .option("--limit <count>", 'Max sessions to show (default: 100; use "all" for full output)');
}

function addSessionsGatewayOptions(command: Command): Command {
  return command
    .option("--agent <id>", "Agent id that owns the session (required for global keys)")
    .option("--url <url>", "Gateway WebSocket URL (defaults to gateway.remote.url when configured)")
    .option("--token <token>", "Gateway token (if required)")
    .option("--password <password>", "Gateway password (password auth)")
    .option("--timeout <ms>", "RPC timeout in milliseconds")
    .option("--json", "Output JSON", false);
}

async function runSessionsListCli(opts: SessionsListCliOptions): Promise<void> {
  setVerbose(Boolean(opts.verbose));
  const { sessionsCommand } = await import("../../commands/sessions.js");
  await sessionsCommand(opts, defaultRuntime);
}

function localSessionsAction(
  subcommand: string,
  unsupportedOptions: readonly (keyof SessionsListCliOptions)[],
  reason: string,
  load: () => Promise<
    (opts: SessionsListCliOptions, runtime: typeof defaultRuntime) => Promise<unknown>
  >,
) {
  return async (opts: SessionsListCliOptions, command: Command): Promise<void> => {
    const parentOpts = command.parent?.opts<SessionsListCliOptions>();
    rejectUnsupportedSessionsParentOptions(subcommand, parentOpts, unsupportedOptions, reason);
    await runCommandWithRuntime(defaultRuntime, async () => {
      const run = await load();
      await run(
        {
          ...opts,
          store: opts.store ?? parentOpts?.store,
          agent: opts.agent ?? parentOpts?.agent,
          ...(!unsupportedOptions.includes("allAgents")
            ? { allAgents: Boolean(opts.allAgents || parentOpts?.allAgents) }
            : {}),
          ...(!unsupportedOptions.includes("json")
            ? { json: Boolean(opts.json || parentOpts?.json) }
            : {}),
        },
        defaultRuntime,
      );
    });
  };
}

function registerSessionsLifecycleCommand(
  sessionsCmd: Command,
  operation: "archive" | "delete",
): void {
  const destructive = operation === "delete";
  const examples: Array<[string, string]> = destructive
    ? [
        ['openclaw sessions delete "agent:main:scratch-1"', "Delete with confirmation."],
        [
          'openclaw sessions delete "agent:main:scratch-1" "agent:main:scratch-2" --yes',
          "Delete several sessions non-interactively.",
        ],
        [
          'openclaw sessions delete "agent:work:scratch-1" --agent work --dry-run',
          "Preview an agent-scoped delete.",
        ],
      ]
    : [
        ['openclaw sessions archive "agent:main:scratch-1"', "Archive one session."],
        [
          'openclaw sessions archive "agent:main:scratch-1" "agent:main:scratch-2"',
          "Archive several sessions.",
        ],
        [
          'openclaw sessions archive "agent:work:scratch-1" --agent work --dry-run',
          "Preview an agent-scoped archive.",
        ],
      ];
  const command = sessionsCmd
    .command(`${operation} <keys...>`)
    .description(
      destructive
        ? "Delete stored sessions and their live artifacts via the running gateway. Retained archives can remain searchable."
        : "Archive stored sessions via the running gateway",
    )
    .option(`--dry-run`, `Preview ${operation} actions without writing`, false);
  if (destructive) {
    command.option("--yes", "Skip the destructive confirmation prompt", false);
  }
  addSessionsGatewayOptions(command)
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples(examples)}${
          destructive
            ? `\n\n${theme.muted(
                "Deletion uses the Control UI lifecycle operation, including transcript archival and runtime cleanup. Retained deleted-session archives can remain eligible for memory search. To remove indexed memories, run `openclaw memory forget --agent <agent-id> --session <id-or-key>` on the Gateway host or container using its state and configuration. Use the agent that owned the deleted session, including for global keys. Memory cleanup runs locally; --url does not forward it to a remote Gateway.",
              )}`
            : ""
        }`,
    )
    .action(async (keys: string[], opts, actionCommand) => {
      const parentOpts = actionCommand.parent?.opts() as SessionsListCliOptions | undefined;
      rejectUnsupportedSessionsParentOptions(
        operation,
        parentOpts,
        ["store", "allAgents", "active", "limit", "statusOnly", "verbose"],
        "the gateway resolves target stores from each key and --agent",
      );
      const timeoutMs = parseStrictPositiveInteger(opts.timeout);
      if (opts.timeout !== undefined && timeoutMs === undefined) {
        throwExpectedCliError("--timeout must be a positive integer (milliseconds).");
      }
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { sessionsLifecycleCommand } = await import("../../commands/sessions-lifecycle.js");
        await sessionsLifecycleCommand(
          operation,
          {
            ...opts,
            keys,
            agent: (opts.agent as string | undefined) ?? parentOpts?.agent,
            timeout: timeoutMs !== undefined ? String(timeoutMs) : undefined,
            json: Boolean(opts.json || parentOpts?.json),
          },
          defaultRuntime,
        );
      });
    });
}

async function runWithVerboseAndTimeout(
  opts: { verbose?: boolean; debug?: boolean; timeout?: unknown },
  action: (params: { verbose: boolean; timeoutMs: number | undefined }) => Promise<void>,
): Promise<void> {
  const verbose = Boolean(opts.verbose || opts.debug);
  setVerbose(verbose);
  await runCommandWithRuntime(defaultRuntime, async () => {
    const timeoutMs = parseOptionalPositiveInteger(opts.timeout, "--timeout", " (milliseconds)");
    await action({ verbose, timeoutMs });
  });
}

export function registerStatusHealthSessionsCommands(program: Command) {
  program
    .command("status")
    .description("Show channel health and recent session recipients")
    .option("--json", "Output JSON instead of text", false)
    .option("--all", "Full diagnosis (read-only, pasteable)", false)
    .option("--usage", "Show model provider usage/quota snapshots", false)
    .option("--agent <id>", "Agent id for --usage auth scope")
    .option("--deep", "Check channels (WhatsApp Web + Telegram + Discord + Slack + Signal)", false)
    .option("--timeout <ms>", "Check timeout in milliseconds")
    .option("--verbose", "Verbose logging", false)
    .option("--debug", "Alias for --verbose", false)
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["openclaw status", "Show channel health + session summary."],
          ["openclaw status --all", "Full diagnosis (read-only)."],
          ["openclaw status --json", "Machine-readable output."],
          ["openclaw status --usage", "Show model provider usage/quota snapshots."],
          [
            "openclaw status --deep",
            "Run channel checks (WA + Telegram + Discord + Slack + Signal).",
          ],
          ["openclaw status --deep --timeout 5000", "Tighten check timeout."],
        ])}`,
    )
    .addHelpText("after", () => formatDocsHelp("/cli/status"))
    .action(async (opts) => {
      await runWithVerboseAndTimeout(opts, async ({ verbose, timeoutMs }) => {
        const { statusCommand } = await import("../../commands/status.js");
        await statusCommand(
          {
            json: Boolean(opts.json),
            all: Boolean(opts.all),
            deep: Boolean(opts.deep),
            usage: Boolean(opts.usage),
            ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
            timeoutMs,
            verbose,
          },
          defaultRuntime,
        );
      });
    });

  program
    .command("health")
    .description("Fetch health from the running gateway")
    .option("--json", "Output JSON instead of text", false)
    .option("--timeout <ms>", "Connection timeout in milliseconds")
    .option("--verbose", "Verbose logging", false)
    .option("--debug", "Alias for --verbose", false)
    .addHelpText("after", () => formatDocsHelp("/cli/health"))
    .action(async (opts) => {
      await runWithVerboseAndTimeout(opts, async ({ verbose, timeoutMs }) => {
        const { healthCommand } = await import("../../commands/health.js");
        await healthCommand(
          {
            json: Boolean(opts.json),
            timeoutMs,
            verbose,
            signal: getAsyncWorkSignal(),
          },
          defaultRuntime,
        );
      });
    });

  const sessionsCmd = addSessionsListOptions(
    program.command("sessions").description("List stored conversation sessions"),
  )
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["openclaw sessions", "List all sessions."],
          ["openclaw sessions --agent work", "List sessions for one agent."],
          ["openclaw sessions --all-agents", "Aggregate sessions across agents."],
          ["openclaw sessions --active 120", "Only last 2 hours."],
          ["openclaw sessions --limit 25", "Show the newest 25 sessions."],
          ["openclaw sessions --json", "Machine-readable output."],
          ["openclaw sessions --store ./tmp/sessions.sqlite", "Use a specific session store."],
        ])}\n\n${theme.muted(
          "Shows token usage per session when the agent reports it; set the model entry's contextTokens to cap the window and show %.",
        )}`,
    )
    .addHelpText("after", () => formatDocsHelp("/cli/sessions"))
    .action(runSessionsListCli);
  sessionsCmd.enablePositionalOptions();

  addSessionsListOptions(
    sessionsCmd.command("list").description("List stored conversation sessions"),
  ).action(async (opts: SessionsListCliOptions, command: Command) => {
    const parentOpts = command.parent?.opts<SessionsListCliOptions>();
    await runSessionsListCli({
      json: Boolean(opts.json || parentOpts?.json),
      ...(opts.statusOnly || parentOpts?.statusOnly ? { statusOnly: true } : {}),
      verbose: Boolean(opts.verbose || parentOpts?.verbose),
      store: opts.store ?? parentOpts?.store,
      agent: opts.agent ?? parentOpts?.agent,
      allAgents: Boolean(opts.allAgents || parentOpts?.allAgents),
      active: opts.active ?? parentOpts?.active,
      limit: opts.limit ?? parentOpts?.limit,
    });
  });

  sessionsCmd
    .command("cleanup")
    .description(
      "Run session-store maintenance (local destructive cleanup requires offline ownership)",
    )
    .option("--store <path>", "Local store selector (destructive cleanup refuses live owners)")
    .option("--agent <id>", "Agent id to maintain (required for multiple explicit agents)")
    .option("--all-agents", "Run maintenance across all configured agents", false)
    .option("--dry-run", "Preview maintenance actions without writing", false)
    .option("--enforce", "Apply maintenance even when configured mode is warn", false)
    .option(
      "--fix-missing",
      "Remove store entries whose transcript files are missing (bypasses age/count retention)",
      false,
    )
    .option(
      "--fix-dm-scope",
      "Retire stale direct-DM session rows that no longer match session.dmScope=main",
      false,
    )
    .option("--active-key <key>", "Protect this session key from budget-eviction")
    .option("--json", "Output JSON", false)
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["openclaw sessions cleanup --dry-run", "Preview stale/cap cleanup."],
          [
            "openclaw sessions cleanup --dry-run --fix-missing",
            "Also preview pruning entries with missing transcript files.",
          ],
          [
            "openclaw sessions cleanup --dry-run --fix-dm-scope",
            "Preview stale direct-DM rows after returning dmScope to main.",
          ],
          ["openclaw sessions cleanup --enforce", "Apply maintenance now."],
          ["openclaw sessions cleanup --agent work --dry-run", "Preview one agent store."],
          ["openclaw sessions cleanup --all-agents --dry-run", "Preview all agent stores."],
          [
            "openclaw sessions cleanup --enforce --store ./tmp/sessions.sqlite",
            "Use an offline store inside OPENCLAW_STATE_DIR.",
          ],
        ])}`,
    )
    .action(
      localSessionsAction(
        "cleanup",
        ["active", "limit", "statusOnly", "verbose"],
        "session-list filters cannot scope session maintenance",
        async () => (await import("../../commands/sessions-cleanup.js")).sessionsCleanupCommand,
      ),
    );

  sessionsCmd
    .command("tail")
    .description("Tail human-readable session trajectory progress")
    .option(
      "--session-key <key>",
      "Session key to tail (default: Gateway running sessions or latest activity)",
    )
    .option("--tail <count>", "Number of existing trajectory events to show", "80")
    .option("--follow", "Continue following for new trajectory events", false)
    .option(
      "--store <path>",
      "Session store selector path (orders by activity without Gateway lookup)",
    )
    .option("--agent <id>", "Agent id to inspect (required for multiple explicit agents)")
    .option("--all-agents", "Aggregate sessions across all configured agents", false)
    .action(
      localSessionsAction(
        "tail",
        ["json", "active", "limit", "statusOnly", "verbose"],
        "trajectory tail emits human-readable progress and selects sessions separately",
        async () => (await import("../../commands/sessions-tail.js")).sessionsTailCommand,
      ),
    );

  sessionsCmd
    .command("export-trajectory")
    .description("Export a redacted trajectory bundle for a stored session")
    .option("--session-key <key>", "Session key to export")
    .option("--output <path>", "Output directory name inside .openclaw/trajectory-exports")
    .option("--workspace <path>", "Workspace root for the export (default: current directory)")
    .option("--store <path>", "Legacy session store selector path")
    .option("--agent <id>", "Agent id for resolving the default session store")
    .option("--request-json-base64 <payload>", "Base64url-encoded export request")
    .option("--json", "Output JSON", false)
    .action(
      localSessionsAction(
        "export-trajectory",
        ["allAgents", "active", "limit", "statusOnly", "verbose"],
        "trajectory export targets one session and cannot apply session-list filters",
        async () => (await import("../../commands/export-trajectory.js")).exportTrajectoryCommand,
      ),
    );

  sessionsCmd
    .command("export-trajectories")
    .description("Export completed SQLite trajectory runs or acknowledge verified uploads")
    .option("--agent <id>", "Agent whose local trajectory store to use (required)")
    .option("--output-dir <path>", "Private destination directory for the archive")
    .option(
      "--list",
      "List pending run identifiers as JSON without writing artifacts (requires --raw)",
      false,
    )
    .option("--raw", "Allow unredacted runtime events or private run identifiers", false)
    .option("--after <cursor>", "Resume after a cursor returned by the exporter")
    .option("--limit-runs <count>", "Maximum whole runs to export (default: 128)")
    .option("--max-logical-bytes <size>", "Maximum uncompressed bytes to export (default: 128mb)")
    .option("--ack <cursor>", "Acknowledge all runs through a verified uploaded cursor")
    .option("--status", "Show local archive and guard status", false)
    .option("--json", "Output JSON", false)
    .action(
      localSessionsAction(
        "export-trajectories",
        ["allAgents", "active", "limit", "statusOnly", "verbose", "store"],
        "bulk trajectory export targets one configured agent store",
        async () =>
          (await import("../../commands/export-trajectories.js")).exportTrajectoriesCommand,
      ),
    );

  registerSessionsLifecycleCommand(sessionsCmd, "archive");
  registerSessionsLifecycleCommand(sessionsCmd, "delete");

  addSessionsGatewayOptions(sessionsCmd.command("import [catalogId] [threadId]"))
    .description("Preserve native catalog transcripts in ordinary OpenClaw sessions")
    .option("--all", "Import every visible catalog session, paging each source", false)
    .option("--catalog <id>", "Catalog to import with --all (for example: claude or codex)")
    .option("--host <hostId>", "Source host (single transcript default: discover the Gateway host)")
    .option("--source-home <id>", "Source home for a single transcript")
    .option("--limit <n>", "Maximum number of sessions to import with --all")
    .option("--dry-run", "List the transcripts that would be imported without writing", false)
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["openclaw sessions import claude <thread-id>", "Preserve a Claude Code transcript."],
          ["openclaw sessions import codex <thread-id>", "Preserve a Codex transcript."],
          ["openclaw sessions import --all --json", "Import or sync every visible transcript."],
          [
            "openclaw sessions import --all --catalog claude --limit 20 --dry-run",
            "Preview a bounded Claude Code import.",
          ],
        ])}`,
    )
    .action(
      async (
        catalogId: string | undefined,
        threadId: string | undefined,
        opts: SessionsImportOptions,
        command: Command,
      ) => {
        const parentOpts = command.parent?.opts<SessionsListCliOptions>();
        rejectUnsupportedSessionsParentOptions(
          "import",
          parentOpts,
          ["store", "allAgents", "active", "limit", "statusOnly", "verbose"],
          "catalog imports use Gateway sources; pass --limit after import to bound --all",
        );
        await runCommandWithRuntime(defaultRuntime, async () => {
          const { sessionsImportCommand } = await import("../sessions-import.js");
          await sessionsImportCommand(
            {
              ...opts,
              catalogId,
              threadId,
              agent: opts.agent ?? parentOpts?.agent,
              json: Boolean(opts.json || parentOpts?.json),
            },
            defaultRuntime,
          );
        });
      },
    );

  const processesCmd = sessionsCmd
    .command("processes")
    .description("List or stop background exec processes for a session via the Gateway");
  processesCmd.enablePositionalOptions();

  addSessionsGatewayOptions(processesCmd.command("list <key>"))
    .option("--port <port>", "Local Gateway port")
    .description("List observed background processes for a session")
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          [
            'openclaw sessions processes list "agent:main:main" --json',
            "List running/completed exec children for one session.",
          ],
          [
            'openclaw sessions processes list "agent:main:main" --agent main --url ws://127.0.0.1:18789 --token $TOKEN --json',
            "Target an explicit Gateway.",
          ],
        ])}\n\n${theme.muted(
          "Backed by sessions.processes.list (operator.read). Use stop with --session-id and --instance from this output.",
        )}`,
    )
    .action(async (key: string, opts, command) => {
      const parentOpts = command.parent?.parent?.opts() as SessionsListCliOptions | undefined; // SAFETY: Commander parent opts match SessionsListCliOptions when present.
      rejectUnsupportedSessionsParentOptions(
        "processes list",
        parentOpts,
        ["store", "allAgents", "active", "limit", "verbose"],
        "process observation uses Gateway session keys and ignores session-list filters",
      );
      const timeoutMs = parseStrictPositiveInteger(opts.timeout);
      if (opts.timeout !== undefined && timeoutMs === undefined) {
        throwExpectedCliError("--timeout must be a positive integer (milliseconds).");
      }
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { sessionsProcessesListCommand } =
          await import("../../commands/sessions-processes.js");
        await sessionsProcessesListCommand(
          {
            key,
            agent: (opts.agent as string | undefined) ?? parentOpts?.agent, // SAFETY: Commander optional string flag.
            timeout: timeoutMs !== undefined ? String(timeoutMs) : undefined,
            url: opts.url as string | undefined, // SAFETY: Gateway client option is string | undefined.
            port: opts.port as string | undefined, // SAFETY: Gateway client option is string | undefined.
            token: opts.token as string | undefined, // SAFETY: Gateway client option is string | undefined.
            password: opts.password as string | undefined, // SAFETY: Gateway client option is string | undefined.
            json: Boolean(opts.json || parentOpts?.json),
          },
          defaultRuntime,
        );
      });
    });

  addSessionsGatewayOptions(processesCmd.command("stop <key> <processId>"))
    .option("--port <port>", "Local Gateway port")
    .description("Stop one observed background process for a session")
    .requiredOption(
      "--session-id <sessionId>",
      "Session id from processes list (refuses when the conversation changed)",
    )
    .requiredOption("--instance <instanceId>", "Process instance id from processes list")
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          [
            'openclaw sessions processes stop "agent:main:main" proc-1 --session-id sess-1 --instance inst-1 --json',
            "Stop one process using ids from processes list.",
          ],
        ])}\n\n${theme.muted(
          "Backed by sessions.processes.stop (operator.write). Requires --session-id and --instance from the matching list response.",
        )}`,
    )
    .action(async (key: string, processId: string, opts, command) => {
      const parentOpts = command.parent?.parent?.opts() as SessionsListCliOptions | undefined; // SAFETY: Commander parent opts match SessionsListCliOptions when present.
      rejectUnsupportedSessionsParentOptions(
        "processes stop",
        parentOpts,
        ["store", "allAgents", "active", "limit", "verbose"],
        "process observation uses Gateway session keys and ignores session-list filters",
      );
      const timeoutMs = parseStrictPositiveInteger(opts.timeout);
      if (opts.timeout !== undefined && timeoutMs === undefined) {
        throwExpectedCliError("--timeout must be a positive integer (milliseconds).");
      }
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { sessionsProcessesStopCommand } =
          await import("../../commands/sessions-processes.js");
        await sessionsProcessesStopCommand(
          {
            key,
            processId,
            sessionId: String(opts.sessionId),
            instanceId: String(opts.instance),
            agent: (opts.agent as string | undefined) ?? parentOpts?.agent, // SAFETY: Commander optional string flag.
            timeout: timeoutMs !== undefined ? String(timeoutMs) : undefined,
            url: opts.url as string | undefined, // SAFETY: Gateway client option is string | undefined.
            port: opts.port as string | undefined, // SAFETY: Gateway client option is string | undefined.
            token: opts.token as string | undefined, // SAFETY: Gateway client option is string | undefined.
            password: opts.password as string | undefined, // SAFETY: Gateway client option is string | undefined.
            json: Boolean(opts.json || parentOpts?.json),
          },
          defaultRuntime,
        );
      });
    });

  addSessionsGatewayOptions(sessionsCmd.command("compact <key>"))
    .description("Compact a stored session transcript via the running gateway")
    .option(
      "--max-lines <count>",
      "Truncate to the last N transcript lines instead of LLM summarization",
    )
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          [
            'openclaw sessions compact "agent:main:main"',
            "LLM-summarize a session to reclaim context budget.",
          ],
          [
            'openclaw sessions compact "agent:main:main" --max-lines 200',
            "Truncate to the last 200 transcript lines instead.",
          ],
          [
            'openclaw sessions compact "agent:work:main" --agent work --json',
            "Target one agent's session and emit JSON.",
          ],
        ])}\n\n${theme.muted(
          "Backed by the sessions.compact gateway RPC; exits non-zero when compaction fails.",
        )}`,
    )
    .action(async (key: string, opts, command) => {
      const parentOpts = command.parent?.opts() as SessionsListCliOptions | undefined;
      rejectUnsupportedSessionsParentOptions(
        "compact",
        parentOpts,
        ["store", "allAgents", "active", "limit", "statusOnly", "verbose"],
        "the gateway resolves the target store from <key> and --agent",
      );
      const maxLines = parseStrictPositiveInteger(opts.maxLines);
      if (opts.maxLines !== undefined && maxLines === undefined) {
        throwExpectedCliError("--max-lines must be a positive integer.");
      }
      const timeoutMs = parseStrictPositiveInteger(opts.timeout);
      if (opts.timeout !== undefined && timeoutMs === undefined) {
        throwExpectedCliError("--timeout must be a positive integer (milliseconds).");
      }
      await runCommandWithRuntime(defaultRuntime, async () => {
        const { sessionsCompactCommand } = await import("../../commands/sessions-compact.js");
        await sessionsCompactCommand(
          {
            key,
            agent: (opts.agent as string | undefined) ?? parentOpts?.agent,
            maxLines,
            timeout: timeoutMs !== undefined ? String(timeoutMs) : undefined,
            url: opts.url as string | undefined,
            token: opts.token as string | undefined,
            password: opts.password as string | undefined,
            json: Boolean(opts.json || parentOpts?.json),
          },
          defaultRuntime,
        );
      });
    });
}
