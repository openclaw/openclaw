import {
  normalizeOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import { THINKING_LEVELS_HELP } from "../../auto-reply/thinking.shared.js";
import { assertCronActiveHours } from "../../cron/active-hours.js";
import type { CronDeliveryPatch, CronJob, CronJobPatch } from "../../cron/types.js";
import { normalizeHttpWebhookUrl } from "../../cron/webhook-url.js";
import type { GatewayRpcOpts } from "../gateway-rpc.js";
import { collectOption } from "../program/helpers.js";
import { CronCliError } from "./cron-cli-error.js";
import { parseCronCommandArgv } from "./input-options.js";
import {
  buildCronCommandShellArgvForGateway,
  getCronChannelOptions,
  parseCronCommandEnv,
  parseCronIntegerOption,
  parseCronNoOutputTimeoutOption,
  parseCronStringList,
} from "./shared.js";
import { normalizeCronSessionTargetOption } from "./thread-id-shared.js";

export function registerCronMutationOptions(command: Command, mode: "add" | "edit"): Command {
  const create = mode === "add";
  return command
    .option("--name <name>", "Job name")
    .option("--display-name <name>", "Human-readable job label")
    .option("--description <text>", "Job description")
    .option(
      "--delete-after-run",
      "Delete one-shot after successful completion (confirmed/no delivery, intentional silence, or best effort); failed/unknown required delivery retains it disabled",
      false,
    )
    .option("--keep-after-run", "Keep one-shot job after it succeeds", false)
    .option("--agent <id>", "Agent id for this job")
    .option("--session <target>", "Session target (main|isolated|current|session:<id>)")
    .option("--session-key <key>", "Session key for job routing")
    .option(
      "--wake <mode>",
      "Deprecated (now|next-heartbeat). Use the schedule to control job timing.",
      create ? "now" : undefined,
    )
    .option("--at <when>", "One-shot time (ISO, offset-less uses --tz) or duration like 20m")
    .option("--every <duration>", "Interval duration (e.g. 10m, 1h)")
    .option("--pacing-min <duration>", "Minimum delay for a dynamic next check")
    .option("--pacing-max <duration>", "Maximum delay for a dynamic next check")
    .option("--active-hours-start <HH:MM>", "Execution window start (inclusive)")
    .option("--active-hours-end <HH:MM>", "Execution window end (exclusive; 24:00 allowed)")
    .option("--active-hours-timezone <zone>", "Execution window timezone (IANA|user|local)")
    .option("--access <program>", "Access for agent turns (standard|daybreak_blue|daybreak_red)")
    .option("--idle-only", "Yield scheduled execution to foreground work")
    .option("--no-idle-only", "Do not require an idle agent")
    .option("--cron <expr>", "Cron expression (5-field or 6-field with seconds)")
    .option("--on-exit <shell>", "Fire once when the watched command exits")
    .option("--on-exit-cwd <path>", "Working directory for the --on-exit watched command")
    .option("--stream-command <json>", "Stream source argv as a JSON array of strings")
    .option("--stream-cwd <path>", "Working directory for the stream source")
    .option("--stream-mode <mode>", "Stream line selection mode (line|match)")
    .option("--stream-match <regex>", "Regex source required for stream match mode")
    .option("--stream-batch-ms <n>", "Quiet-window batch delay in milliseconds")
    .option("--stream-max-batch-bytes <n>", "Maximum UTF-8 bytes per stream batch")
    .option(
      "--tz <iana>",
      "Timezone for cron expressions (IANA; cron default: Gateway host local timezone)",
      create ? "" : undefined,
    )
    .option("--stagger <duration>", "Cron stagger window (e.g. 30s, 5m)")
    .option("--exact", "Disable cron staggering (set stagger to 0)", create ? false : undefined)
    .option("--trigger-script <path|->", "Condition script file, or - for stdin")
    .option("--trigger-once", "Disable after the first successful triggered run", false)
    .option("--system-event <text>", "System event payload (main session)")
    .option("--message <text>", "Agent message payload")
    .option(
      "--skip-if-scratch-empty",
      "Skip agent turns with present, empty scratch (missing scratch still runs)",
    )
    .option("--no-skip-if-scratch-empty", "Run agent turns even with empty scratch")
    .option("--include-reasoning", "Include reasoning in agent job delivery")
    .option("--no-include-reasoning", "Keep reasoning out of agent job delivery")
    .option("--script <file|->", "Headless script payload file, or - for stdin")
    .option("--script-timeout-seconds <n>", "Script wall-clock timeout seconds")
    .option("--script-tool-budget <n>", "Maximum script tool calls")
    .option(
      "--command <shell>",
      "Command payload run through the Gateway host shell (sh -lc, or cmd.exe on Windows)",
    )
    .option("--command-argv <json>", "Command payload argv as JSON array of strings")
    .option("--command-cwd <path>", "Working directory for command payloads")
    .option(
      "--command-env <KEY=VALUE>",
      "Environment override for command payloads (repeatable; edit replaces all stored overrides)",
      collectOption,
    )
    .option("--command-input <text>", "stdin for command payloads")
    .option("--thinking <level>", `Thinking level for agent jobs (${THINKING_LEVELS_HELP})`)
    .option(
      "--model <model>",
      "Model override for agent jobs (provider/model or alias; append @<profileId> to choose the job's account)",
    )
    .option("--fallbacks <list>", "Fallback model list for agent jobs")
    .option(
      "--timeout-seconds <n>",
      "Timeout seconds for agent or command jobs (non-negative integer; 0 disables scheduler timeout)",
    )
    .option("--no-output-timeout-seconds <n>", "No-output timeout seconds for command jobs")
    .option("--output-max-bytes <n>", "Maximum captured stdout/stderr bytes for command jobs")
    .option(
      "--light-context",
      "Use lightweight bootstrap context for agent jobs",
      create ? false : undefined,
    )
    .option(
      "--tools <list>",
      'Tool allow-list (e.g. exec,read or exec read; "" disables all tools)',
    )
    .option("--announce", "Fallback-deliver final text to a chat", create ? false : undefined)
    .option("--deliver", "Deprecated (use --announce). Fallback-delivers final text to a chat.")
    .option("--no-deliver", "Disable runner fallback delivery")
    .option("--webhook <url>", "POST the finished payload to a webhook URL")
    .option(
      "--delivery-target <target>",
      "Dynamic delivery target (owner: positively identified owner DM)",
    )
    .option("--direct-policy <policy>", "Direct-message delivery policy (allow|block)")
    .option(
      "--channel <channel>",
      `Delivery channel (${getCronChannelOptions()})`,
      create ? "last" : undefined,
    )
    .option("--to <dest>", "Delivery destination (E.164, Telegram chatId, or Discord channel/user)")
    .option("--thread-id <id>", "Telegram forum topic thread id")
    .option("--account <id>", "Channel account id for delivery (multi-account setups)")
    .option(
      "--best-effort-deliver",
      create
        ? "Do not fail the job if delivery fails"
        : "Do not fail job if delivery fails (also implies --announce when used alone)",
      create ? false : undefined,
    );
}

export function assertCronNoSetClearConflict(flag: string, hasValue: boolean, clear: unknown) {
  if (hasValue && clear) {
    throw new CronCliError(`Use --${flag} or --clear-${flag}, not both`);
  }
}

export function assertCronNonBlankFlags(
  opts: Record<string, unknown>,
  specs: ReadonlyArray<readonly [string, string]>,
) {
  for (const [key, flag] of specs) {
    if (typeof opts[key] === "string" && !readNonBlankString(opts[key])) {
      throw new CronCliError(`${flag} must not be blank`);
    }
  }
}

export function resolveCronBooleanPairOption(
  trueFlag: unknown,
  falseFlag: unknown,
  errorMessage: string,
): boolean | undefined {
  if (trueFlag && falseFlag) {
    throw new CronCliError(errorMessage);
  }
  return trueFlag ? true : falseFlag ? false : undefined;
}

export const resolveCronDeleteAfterRunOption = (opts: Record<string, unknown>) =>
  resolveCronBooleanPairOption(
    opts.deleteAfterRun,
    opts.keepAfterRun,
    "Choose --delete-after-run or --keep-after-run, not both",
  );

export function parseCronWakeModeOption(value: unknown, defaultMode?: "now") {
  if (defaultMode === undefined && typeof value !== "string") {
    return undefined;
  }
  const wakeMode = normalizeOptionalString(value) ?? defaultMode;
  if (wakeMode !== "now" && wakeMode !== "next-heartbeat") {
    throw new CronCliError("--wake must be now or next-heartbeat");
  }
  return wakeMode;
}

export function parseCronSessionTargetOption(value: unknown): CronJob["sessionTarget"] | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const sessionTarget = normalizeCronSessionTargetOption(value);
  if (!sessionTarget) {
    throw new CronCliError("--session must be main, isolated, current, or session:<id>");
  }
  return sessionTarget;
}

export function parseCronDeliveryModeOptions(opts: Record<string, unknown>, mode: "add" | "edit") {
  const webhookUrl =
    typeof opts.webhook === "string"
      ? (normalizeHttpWebhookUrl(opts.webhook) ?? undefined)
      : undefined;
  if (typeof opts.webhook === "string" && !webhookUrl) {
    throw new CronCliError("--webhook must be a valid http(s) URL");
  }
  const hasAnnounce = Boolean(opts.announce) || opts.deliver === true;
  const hasWebhook = Boolean(webhookUrl);
  const modeFlags =
    mode === "add"
      ? [hasAnnounce, opts.deliver === false, hasWebhook]
      : [Boolean(opts.announce), typeof opts.deliver === "boolean", hasWebhook];
  if (modeFlags.filter(Boolean).length > 1) {
    throw new CronCliError(
      `Choose at most one of --announce, --no-deliver, or --webhook${mode === "edit" ? "." : ""}`,
    );
  }
  const explicitMode: "webhook" | "announce" | "none" | undefined = hasWebhook
    ? "webhook"
    : hasAnnounce
      ? "announce"
      : opts.deliver === false
        ? "none"
        : undefined;
  return { explicitMode, hasWebhook, webhookUrl };
}

export async function assertCronAgentTurnOnlyBooleanFlags(
  opts: Record<string, unknown>,
  hasAgentTurn: () => boolean | Promise<boolean>,
  requirement: string,
) {
  for (const [key, flag] of [
    ["skipIfScratchEmpty", "skip-if-scratch-empty"],
    ["includeReasoning", "include-reasoning"],
  ] as const) {
    if (typeof opts[key] === "boolean" && !(await hasAgentTurn())) {
      throw new CronCliError(`--${flag}/--no-${flag} require ${requirement}`);
    }
  }
}

export function parseCronCommonPayloadOptions(
  opts: GatewayRpcOpts & Record<string, unknown>,
  mode: "add" | "edit",
) {
  const commandShell = readNonBlankString(opts.command);
  const commandArgv = parseCronCommandArgv(opts.commandArgv);
  // File arguments identify exact local paths; trimming can select another file.
  assertCronNonBlankFlags(opts, [["script", "--script"]]);
  const scriptPath = readNonBlankString(opts.script);
  if (commandShell && commandArgv) {
    throw new CronCliError(
      "Pass command payload either with --command or --command-argv, not both.",
    );
  }
  const skipTimeout =
    mode === "add" && Boolean(normalizeOptionalString(opts.systemEvent) || scriptPath);
  const timeoutSeconds = skipTimeout
    ? undefined
    : parseCronIntegerOption(opts.timeoutSeconds, "--timeout-seconds", "non-negative");
  const command = {
    cwd: readNonBlankString(opts.commandCwd),
    env: parseCronCommandEnv(opts.commandEnv),
    // Unlike cwd, command stdin intentionally accepts empty and whitespace strings.
    input: typeof opts.commandInput === "string" ? opts.commandInput : undefined,
    noOutputTimeoutSeconds: parseCronNoOutputTimeoutOption(opts),
    outputMaxBytes: parseCronIntegerOption(opts.outputMaxBytes, "--output-max-bytes"),
  };
  const script = {
    timeoutSeconds: parseCronIntegerOption(opts.scriptTimeoutSeconds, "--script-timeout-seconds"),
    toolBudget: parseCronIntegerOption(opts.scriptToolBudget, "--script-tool-budget"),
  };
  return {
    scriptPath,
    commandShell,
    commandArgv,
    commandEnv: command.env,
    toolsAllow: parseCronStringList(opts.tools),
    fallbacks: parseCronStringList(opts.fallbacks),
    timeoutSeconds,
    script,
    hasCommandPatch: Boolean(
      commandShell ||
      commandArgv ||
      opts.commandEnv !== undefined ||
      Object.values(command).some((value) => value !== undefined),
    ),
    hasScriptPatch: Boolean(scriptPath || Object.values(script).some((v) => v !== undefined)),
    buildCommandPayload: async () => ({
      kind: "command" as const,
      argv:
        commandArgv ??
        (commandShell ? await buildCronCommandShellArgvForGateway(commandShell, opts) : undefined),
      ...command,
      timeoutSeconds,
    }),
  };
}

export async function resolveCronExecutionPolicyOptions(
  opts: Record<string, unknown>,
  loadExistingJob?: () => Promise<CronJob>,
): Promise<Pick<CronJobPatch, "activeHours" | "idleOnly" | "cyberAccessProgram">> {
  const patch: Pick<CronJobPatch, "activeHours" | "idleOnly" | "cyberAccessProgram"> = {};
  assertCronNoSetClearConflict("access", opts.access !== undefined, opts.clearAccess);
  if (opts.clearAccess) {
    patch.cyberAccessProgram = null;
  } else if (opts.access !== undefined) {
    if (
      opts.access !== "standard" &&
      opts.access !== "daybreak_blue" &&
      opts.access !== "daybreak_red"
    ) {
      throw new CronCliError("--access must be standard, daybreak_blue, or daybreak_red");
    }
    patch.cyberAccessProgram = opts.access;
  }
  if (opts.clearIdleOnly && typeof opts.idleOnly === "boolean") {
    throw new CronCliError("Use --idle-only/--no-idle-only or --clear-idle-only, not both");
  }
  if (opts.clearIdleOnly || typeof opts.idleOnly === "boolean") {
    patch.idleOnly = opts.clearIdleOnly ? null : Boolean(opts.idleOnly);
  }
  const hasWindow = [opts.activeHoursStart, opts.activeHoursEnd, opts.activeHoursTimezone].some(
    (value) => value !== undefined,
  );
  if (opts.clearActiveHours && hasWindow) {
    throw new CronCliError("Use --clear-active-hours or active-hours options, not both");
  }
  if (opts.clearActiveHours) {
    patch.activeHours = null;
  } else if (hasWindow) {
    const existing = loadExistingJob ? (await loadExistingJob()).activeHours : undefined;
    const pickTrimmed = (value: unknown, fallback?: string) =>
      typeof value === "string" ? value.trim() : fallback;
    const start = pickTrimmed(opts.activeHoursStart, existing?.start);
    const end = pickTrimmed(opts.activeHoursEnd, existing?.end);
    const timezone = pickTrimmed(opts.activeHoursTimezone, existing?.timezone);
    if (start === undefined || end === undefined) {
      throw new CronCliError(
        "A new active window requires --active-hours-start and --active-hours-end",
      );
    }
    const activeHours = { start, end, ...(timezone !== undefined ? { timezone } : {}) };
    try {
      assertCronActiveHours(activeHours);
    } catch (error) {
      throw error instanceof Error ? new CronCliError(error) : error;
    }
    patch.activeHours = activeHours;
  }
  return patch;
}

export function parseCronDeliveryPolicyOptions(
  opts: Record<string, unknown>,
): Pick<CronDeliveryPatch, "target" | "directPolicy"> {
  const policy: Pick<CronDeliveryPatch, "target" | "directPolicy"> = {};
  assertCronNoSetClearConflict(
    "delivery-target",
    opts.deliveryTarget !== undefined,
    opts.clearDeliveryTarget,
  );
  if (opts.clearDeliveryTarget) {
    policy.target = null;
  } else if (opts.deliveryTarget !== undefined) {
    if (opts.deliveryTarget !== "owner") {
      throw new CronCliError("--delivery-target must be owner");
    }
    if (opts.to !== undefined || opts.threadId !== undefined || opts.webhook !== undefined) {
      throw new CronCliError(
        "--delivery-target owner cannot be combined with --to, --thread-id, or --webhook",
      );
    }
    policy.target = "owner";
  }
  assertCronNoSetClearConflict(
    "direct-policy",
    opts.directPolicy !== undefined,
    opts.clearDirectPolicy,
  );
  if (opts.clearDirectPolicy) {
    policy.directPolicy = null;
  } else if (opts.directPolicy !== undefined) {
    if (opts.directPolicy !== "allow" && opts.directPolicy !== "block") {
      throw new CronCliError("--direct-policy must be allow or block");
    }
    if (opts.webhook !== undefined) {
      throw new CronCliError("--direct-policy requires chat delivery, not --webhook");
    }
    policy.directPolicy = opts.directPolicy;
  }
  return policy;
}
