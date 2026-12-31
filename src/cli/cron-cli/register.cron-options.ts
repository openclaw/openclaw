import type { Command } from "commander";
import { THINKING_LEVELS_HELP } from "../../auto-reply/thinking.shared.js";
import { assertCronActiveHours } from "../../cron/active-hours.js";
import type { CronDeliveryPatch, CronJob, CronJobPatch } from "../../cron/types.js";
import { collectOption } from "../program/helpers.js";
import { CronCliError } from "./cron-cli-error.js";
import { getCronChannelOptions } from "./shared.js";

export function registerCronMutationOptions(command: Command, mode: "add" | "edit"): Command {
  const create = mode === "add";
  return command
    .option("--name <name>", "Job name")
    .option("--display-name <name>", "Human-readable job label")
    .option("--description <text>", "Job description")
    .option("--lifetime <kind>", "Label as temporary or lasting; keep completed one-shots")
    .option(
      "--outlive-conversation",
      "Keep the automation running after the conversation that created it is archived or deleted",
    )
    .option(
      "--no-outlive-conversation",
      "Pause the automation when the conversation that created it is archived or deleted",
    )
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

export async function resolveCronExecutionPolicyOptions(
  opts: Record<string, unknown>,
  loadExistingJob?: () => Promise<CronJob>,
): Promise<
  Pick<
    CronJobPatch,
    "activeHours" | "idleOnly" | "cyberAccessProgram" | "lifetime" | "outliveConversation"
  >
> {
  const patch: Pick<
    CronJobPatch,
    "activeHours" | "idleOnly" | "cyberAccessProgram" | "lifetime" | "outliveConversation"
  > = {};
  if (typeof opts.outliveConversation === "boolean") {
    patch.outliveConversation = opts.outliveConversation;
  }
  if (opts.lifetime !== undefined) {
    if (opts.lifetime !== "temporary" && opts.lifetime !== "lasting") {
      throw new CronCliError("--lifetime must be temporary or lasting");
    }
    if (opts.deleteAfterRun) {
      throw new CronCliError("Use --lifetime or --delete-after-run, not both");
    }
    patch.lifetime = opts.lifetime;
  }
  if (opts.clearAccess && opts.access !== undefined) {
    throw new CronCliError("Use --access or --clear-access, not both");
  }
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
  if (opts.clearIdleOnly) {
    patch.idleOnly = null;
  } else if (typeof opts.idleOnly === "boolean") {
    patch.idleOnly = opts.idleOnly;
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
    const start =
      typeof opts.activeHoursStart === "string" ? opts.activeHoursStart.trim() : existing?.start;
    const end =
      typeof opts.activeHoursEnd === "string" ? opts.activeHoursEnd.trim() : existing?.end;
    const timezone =
      typeof opts.activeHoursTimezone === "string"
        ? opts.activeHoursTimezone.trim()
        : existing?.timezone;
    if (start === undefined || end === undefined) {
      throw new CronCliError(
        "A new active window requires --active-hours-start and --active-hours-end",
      );
    }
    const activeHours = { start, end, ...(timezone !== undefined ? { timezone } : {}) };
    try {
      assertCronActiveHours(activeHours);
    } catch (error) {
      if (error instanceof Error) {
        throw new CronCliError(error);
      }
      throw error;
    }
    patch.activeHours = activeHours;
  }
  return patch;
}

export function parseCronDeliveryPolicyOptions(
  opts: Record<string, unknown>,
): Pick<CronDeliveryPatch, "target" | "directPolicy"> {
  const policy: Pick<CronDeliveryPatch, "target" | "directPolicy"> = {};
  if (opts.deliveryTarget !== undefined) {
    if (opts.clearDeliveryTarget) {
      throw new CronCliError("Use --delivery-target or --clear-delivery-target, not both");
    }
    if (opts.deliveryTarget !== "owner") {
      throw new CronCliError("--delivery-target must be owner");
    }
    if (opts.to !== undefined || opts.threadId !== undefined || opts.webhook !== undefined) {
      throw new CronCliError(
        "--delivery-target owner cannot be combined with --to, --thread-id, or --webhook",
      );
    }
    policy.target = "owner";
  } else if (opts.clearDeliveryTarget) {
    policy.target = null;
  }
  if (opts.directPolicy !== undefined) {
    if (opts.clearDirectPolicy) {
      throw new CronCliError("Use --direct-policy or --clear-direct-policy, not both");
    }
    if (opts.directPolicy !== "allow" && opts.directPolicy !== "block") {
      throw new CronCliError("--direct-policy must be allow or block");
    }
    if (opts.webhook !== undefined) {
      throw new CronCliError("--direct-policy requires chat delivery, not --webhook");
    }
    policy.directPolicy = opts.directPolicy;
  } else if (opts.clearDirectPolicy) {
    policy.directPolicy = null;
  }
  return policy;
}
