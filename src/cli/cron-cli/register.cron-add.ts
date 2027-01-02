import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { resolveCronCurrentSessionTarget } from "../../cron/session-target.js";
import { normalizeHttpWebhookUrl } from "../../cron/webhook-url.js";
import { defaultRuntime } from "../../runtime.js";
import { formatCliCommand } from "../command-format.js";
import type { GatewayRpcOpts } from "../gateway-rpc.js";
import { addGatewayClientOptions, callGatewayFromCli } from "../gateway-rpc.js";
import { CronCliError } from "./cron-cli-error.js";
import { parseCronCommandArgv } from "./input-options.js";
import { listCronJobsFromGateway } from "./list-jobs.js";
import { createCronOutputCommand } from "./output-mode.js";
import {
  parseCronDeliveryPolicyOptions,
  registerCronMutationOptions,
  resolveCronExecutionPolicyOptions,
} from "./register.cron-options.js";
import { resolveCronCreateScheduleFromArgs } from "./schedule-options.js";
import {
  assertCronCliJobSpec,
  assertCronTimeoutSupported,
  buildCronCommandShellArgvForGateway,
  coerceCronDeliveryPreviews,
  enrichCronJsonWithStatus,
  handleCronCliError,
  parseCronCommandEnv,
  parseCronIntegerOption,
  parseCronNoOutputTimeoutOption,
  parseCronStringList,
  parseCronStringOption,
  parseCronThinkingOption,
  requireCronAgentId,
  printCronJson,
  printCronList,
  warnIfCronSchedulerDisabled,
} from "./shared.js";
import { normalizeCronSessionTargetOption, parseCronThreadIdOption } from "./thread-id-shared.js";
import { readCronPayloadScript, readCronTriggerScript } from "./trigger-options.js";

const DECLARATION_UNRECONCILED_FIELDS = {
  "--name": "name",
  "--description": "description",
  "--session": "sessionTarget",
  "--session-key": "sessionKey",
  "--wake": "wakeMode",
  "--delete-after-run": "deleteAfterRun",
  "--keep-after-run": "deleteAfterRun",
} as const;

type DeclarationOptionRequest = {
  flag: keyof typeof DECLARATION_UNRECONCILED_FIELDS;
  value: string | boolean | undefined;
  editArgs?: string;
};

function warnUnappliedDeclarationOptions(
  job: Record<string, unknown>,
  requested: ReadonlyArray<DeclarationOptionRequest>,
  gateway: Pick<GatewayRpcOpts, "url" | "port" | "token" | "password">,
): void {
  const unapplied = requested.filter(({ flag, value }) => {
    const stored = job[DECLARATION_UNRECONCILED_FIELDS[flag]];
    return (
      value !== undefined &&
      (typeof value === "boolean" ? Boolean(stored) : (stored ?? "")) !== value
    );
  });
  if (unapplied.length === 0) {
    return;
  }
  const instructions = unapplied.map(
    ({ flag, editArgs }) => editArgs ?? `${flag} with the value you passed to this add`,
  );
  const gatewayFlags = (["url", "port", "token", "password"] as const)
    .filter((key) => gateway[key] !== undefined)
    .map((key) => `--${key}`);
  defaultRuntime.error(
    theme.warn(
      [
        `--declaration-key matched an existing job and kept its stored ${unapplied.map(({ flag }) => flag).join(", ")}.`,
        typeof job.id === "string" && job.id.startsWith("-")
          ? `To apply them, run ${formatCliCommand("openclaw automations edit")} with ${instructions.join("; ")}, then -- and the job id as one argument, since it starts with a hyphen.`
          : `To apply them, run ${formatCliCommand("openclaw automations edit")} with the job id as one argument, plus: ${instructions.join("; ")}.`,
        ...(gatewayFlags.length > 0
          ? [
              `Also pass the same Gateway options you passed to this add: ${gatewayFlags.join(", ")}.`,
            ]
          : []),
        typeof job.id === "string" && sanitizeTerminalText(job.id) === job.id
          ? `Job id (also job.id in the JSON output): ${job.id}`
          : "The job id is job.id in the JSON output.",
      ].join(" "),
    ),
  );
}

export function registerCronStatusCommand(cron: Command) {
  addGatewayClientOptions(
    createCronOutputCommand(cron, "status")
      .description("Show automations scheduler status")
      .action(async (opts) => {
        try {
          const res = await callGatewayFromCli("cron.status", opts, {});
          printCronJson(res);
        } catch (err) {
          handleCronCliError(err);
        }
      }),
  );
}

export function registerCronListCommand(cron: Command) {
  addGatewayClientOptions(
    cron
      .command("list")
      .description("List automations")
      .option("--all", "Include disabled jobs", false)
      .option("--agent <id>", "Filter by agent id")
      .option("--query <text>", "Filter automations by search text")
      .option("--json", "Output JSON", false)
      .action(async (opts) => {
        try {
          const listParams: { includeDisabled: boolean; agentId?: string; query?: string } = {
            includeDisabled: Boolean(opts.all),
          };
          const agentId = parseCronStringOption(opts.agent, "--agent");
          if (agentId) {
            listParams.agentId = requireCronAgentId(agentId);
          }
          const query = normalizeOptionalString(opts.query);
          if (query) {
            listParams.query = query;
          }
          const res = await listCronJobsFromGateway(opts, listParams);
          if (opts.json) {
            printCronJson(enrichCronJsonWithStatus(res));
            return;
          }
          const deliveryPreviews = coerceCronDeliveryPreviews(res);
          const schedulerDisabled = await warnIfCronSchedulerDisabled(opts);
          printCronList(res.jobs, defaultRuntime, { deliveryPreviews, schedulerDisabled });
        } catch (err) {
          handleCronCliError(err);
        }
      }),
  );
}

export function registerCronAddCommand(cron: Command) {
  addGatewayClientOptions(
    registerCronMutationOptions(
      createCronOutputCommand(cron, "add")
        .description("Add an automation")
        .argument("[scheduleOrName]", "Schedule string, or job name when using --at/--every/--cron")
        .argument("[message]", "Agent message when using a positional schedule"),
      "add",
    )
      .option("--declaration-key <key>", "Key to avoid duplicate declarations")
      .option("--disabled", "Create job disabled", false)
      .action(
        async (
          nameArg: string | undefined,
          messageArg: string | undefined,
          opts: GatewayRpcOpts & Record<string, unknown>,
          cmd: Command,
        ) => {
          try {
            const executionPolicy = await resolveCronExecutionPolicyOptions(opts);
            const deliveryPolicy = parseCronDeliveryPolicyOptions(opts);
            for (const [flag, cwd] of [
              ["--command-cwd", opts.commandCwd],
              ["--on-exit-cwd", opts.onExitCwd],
              ["--stream-cwd", opts.streamCwd],
            ] as const) {
              if (typeof cwd === "string" && !normalizeOptionalString(cwd)) {
                throw new CronCliError(`${flag} must not be blank`);
              }
            }
            const hasScheduleFlag =
              typeof opts.at === "string" ||
              typeof opts.cron === "string" ||
              typeof opts.every === "string" ||
              typeof opts.onExit === "string" ||
              typeof opts.streamCommand === "string";
            const positionalSchedule = hasScheduleFlag ? undefined : nameArg;
            const schedule = resolveCronCreateScheduleFromArgs({ ...opts, positionalSchedule });

            const wakeMode = normalizeOptionalString(opts.wake);
            if (wakeMode !== "now" && wakeMode !== "next-heartbeat") {
              throw new CronCliError("--wake must be now or next-heartbeat");
            }

            const rawAgentId = parseCronStringOption(opts.agent, "--agent");
            const agentId = rawAgentId ? requireCronAgentId(rawAgentId) : undefined;

            const hasAnnounce = Boolean(opts.announce) || opts.deliver === true;
            const hasNoDeliver = opts.deliver === false;
            const webhookUrl =
              typeof opts.webhook === "string" ? normalizeHttpWebhookUrl(opts.webhook) : null;
            if (typeof opts.webhook === "string" && !webhookUrl) {
              throw new CronCliError("--webhook must be a valid http(s) URL");
            }
            const hasWebhook = Boolean(webhookUrl);
            const deliveryFlagCount = [hasAnnounce, hasNoDeliver, hasWebhook].filter(
              Boolean,
            ).length;
            if (deliveryFlagCount > 1) {
              throw new CronCliError(
                "Choose at most one of --announce, --no-deliver, or --webhook",
              );
            }

            const resolvedPayload = await (async () => {
              const systemEvent = normalizeOptionalString(opts.systemEvent) ?? "";
              const optionMessage = readNonBlankString(opts.message);
              const positionalMessage = readNonBlankString(messageArg);
              const commandShell = readNonBlankString(opts.command);
              const commandArgv = parseCronCommandArgv(opts.commandArgv);
              const scriptPath = readNonBlankString(opts.script);
              if (typeof opts.script === "string" && !scriptPath) {
                throw new CronCliError("--script must not be blank");
              }
              const toolsAllow = parseCronStringList(opts.tools);
              if (optionMessage && positionalMessage && optionMessage !== positionalMessage) {
                throw new CronCliError(
                  "Pass the automation message either positionally or with --message, not both.",
                );
              }
              const message = optionMessage ?? positionalMessage ?? "";
              if (commandShell && commandArgv) {
                throw new CronCliError(
                  "Pass command payload either with --command or --command-argv, not both.",
                );
              }
              const chosen = [
                Boolean(systemEvent),
                Boolean(message),
                Boolean(commandShell) || Boolean(commandArgv),
                Boolean(scriptPath),
              ].filter(Boolean).length;
              if (chosen !== 1) {
                throw new CronCliError(
                  "Choose exactly one payload: --system-event, --message, --command, or --script",
                );
              }
              if (opts.lightContext && !message) {
                throw new CronCliError(
                  "--light-context requires --message or a positional message",
                );
              }
              const noOutputTimeoutSeconds = parseCronNoOutputTimeoutOption(opts);
              if (!commandShell && !commandArgv) {
                for (const [flag, value] of [
                  ["--command-cwd", opts.commandCwd],
                  ["--command-env", opts.commandEnv],
                  ["--command-input", opts.commandInput],
                  ["--no-output-timeout-seconds", noOutputTimeoutSeconds],
                  ["--output-max-bytes", opts.outputMaxBytes],
                ] as const) {
                  if (value !== undefined) {
                    throw new CronCliError(`${flag} requires --command or --command-argv`);
                  }
                }
              }
              if (typeof opts.skipIfScratchEmpty === "boolean" && !message) {
                throw new CronCliError(
                  "--skip-if-scratch-empty/--no-skip-if-scratch-empty require --message",
                );
              }
              if (typeof opts.includeReasoning === "boolean" && !message) {
                throw new CronCliError(
                  "--include-reasoning/--no-include-reasoning require --message",
                );
              }
              if (systemEvent) {
                if (opts.timeoutSeconds !== undefined) {
                  assertCronTimeoutSupported("systemEvent");
                }
                return {
                  kind: "systemEvent" as const,
                  text: systemEvent,
                  ...(toolsAllow ? { toolsAllow } : {}),
                };
              }
              if (scriptPath) {
                if (opts.timeoutSeconds !== undefined) {
                  assertCronTimeoutSupported("script");
                }
                const scriptTimeoutSeconds = parseCronIntegerOption(
                  opts.scriptTimeoutSeconds,
                  "--script-timeout-seconds",
                );
                const scriptToolBudget = parseCronIntegerOption(
                  opts.scriptToolBudget,
                  "--script-tool-budget",
                );
                return {
                  kind: "script" as const,
                  timeoutSeconds: scriptTimeoutSeconds,
                  toolBudget: scriptToolBudget,
                  toolsAllow,
                  script: await readCronPayloadScript(scriptPath),
                };
              }
              const timeoutSeconds = parseCronIntegerOption(
                opts.timeoutSeconds,
                "--timeout-seconds",
                "non-negative",
              );
              if (commandShell || commandArgv) {
                const outputMaxBytes = parseCronIntegerOption(
                  opts.outputMaxBytes,
                  "--output-max-bytes",
                );
                return {
                  kind: "command" as const,
                  argv:
                    commandArgv ??
                    (await buildCronCommandShellArgvForGateway(commandShell ?? "", opts)),
                  cwd: readNonBlankString(opts.commandCwd),
                  env: parseCronCommandEnv(opts.commandEnv),
                  input: typeof opts.commandInput === "string" ? opts.commandInput : undefined,
                  timeoutSeconds,
                  noOutputTimeoutSeconds,
                  outputMaxBytes,
                  ...(toolsAllow ? { toolsAllow } : {}),
                };
              }
              return {
                kind: "agentTurn" as const,
                message,
                model: normalizeOptionalString(opts.model),
                fallbacks: parseCronStringList(opts.fallbacks),
                thinking: parseCronThinkingOption(opts.thinking),
                timeoutSeconds,
                lightContext: opts.lightContext === true ? true : undefined,
                ...(typeof opts.skipIfScratchEmpty === "boolean"
                  ? { skipIfScratchEmpty: opts.skipIfScratchEmpty }
                  : {}),
                ...(typeof opts.includeReasoning === "boolean"
                  ? { includeReasoning: opts.includeReasoning }
                  : {}),
                toolsAllow,
              };
            })();

            const sessionSource = cmd.getOptionValueSource("session");
            const isDeliveryPayload = resolvedPayload.kind !== "systemEvent";
            const inferredSessionTarget = isDeliveryPayload ? "isolated" : "main";
            const sessionTarget =
              sessionSource === "cli"
                ? normalizeCronSessionTargetOption(opts.session)
                : inferredSessionTarget;
            if (!sessionTarget) {
              throw new CronCliError("--session must be main, isolated, current, or session:<id>");
            }
            if (opts.deleteAfterRun && opts.keepAfterRun) {
              throw new CronCliError("Choose --delete-after-run or --keep-after-run, not both");
            }

            await assertCronCliJobSpec({ sessionTarget, payload: resolvedPayload });
            const supportsChatDelivery =
              isDeliveryPayload &&
              (sessionTarget !== "main" || resolvedPayload.kind === "agentTurn");
            if ((opts.announce || typeof opts.deliver === "boolean") && !supportsChatDelivery) {
              throw new CronCliError(
                "--announce/--no-deliver require an agentTurn job or a non-main command or script job.",
              );
            }

            const accountId = normalizeOptionalString(opts.account);
            const threadId = parseCronThreadIdOption(opts.threadId);
            const hasThreadId = typeof threadId === "number";
            const hasChatDeliveryTarget =
              deliveryPolicy.target !== undefined ||
              deliveryPolicy.directPolicy !== undefined ||
              cmd.getOptionValueSource("channel") === "cli" ||
              typeof opts.to === "string" ||
              Boolean(accountId) ||
              hasThreadId;

            if (hasChatDeliveryTarget && !supportsChatDelivery) {
              throw new CronCliError(
                "--channel, --to, --account, and --thread-id require an agentTurn job or a non-main command or script job with delivery.",
              );
            }
            if (hasWebhook && hasChatDeliveryTarget) {
              throw new CronCliError("--webhook cannot be combined with chat delivery options.");
            }

            const deliveryMode = hasWebhook
              ? "webhook"
              : supportsChatDelivery &&
                  (sessionTarget !== "main" ||
                    hasAnnounce ||
                    hasNoDeliver ||
                    hasChatDeliveryTarget ||
                    opts.bestEffortDeliver)
                ? hasNoDeliver
                  ? "none"
                  : "announce"
                : undefined;

            const optionName = normalizeOptionalString(opts.name);
            const positionalName = hasScheduleFlag ? normalizeOptionalString(nameArg) : undefined;
            if (optionName && positionalName && optionName !== positionalName) {
              throw new CronCliError(
                "Pass the automation name either positionally or with --name, not both.",
              );
            }
            const name = optionName ?? positionalName ?? "";
            if (!name) {
              throw new CronCliError("Cron job name is required. Pass a name or --name <name>.");
            }

            const description = normalizeOptionalString(opts.description);
            const declarationKey = parseCronStringOption(opts.declarationKey, "--declaration-key");
            const displayName = parseCronStringOption(opts.displayName, "--display-name");
            const pacingMin = parseCronStringOption(opts.pacingMin, "--pacing-min");
            const pacingMax = parseCronStringOption(opts.pacingMax, "--pacing-max");

            const sessionKey = normalizeOptionalString(opts.sessionKey);
            const triggerScriptPath = readNonBlankString(opts.triggerScript);
            if ((opts.triggerOnce || opts.triggerScript !== undefined) && !triggerScriptPath) {
              throw new CronCliError(
                `--trigger-${opts.triggerOnce ? "once requires --trigger-script" : "script must not be blank"}`,
              );
            }
            const trigger = triggerScriptPath && {
              script: await readCronTriggerScript(triggerScriptPath),
              ...(opts.triggerOnce ? { once: true } : {}),
            };

            if (
              (resolvedPayload.kind === "agentTurn" || resolvedPayload.kind === "script") &&
              !agentId
            ) {
              defaultRuntime.error(
                theme.warn(
                  "No --agent specified; the job will run with the configured default agent. " +
                    "Specify --agent to choose a specific agent, or set agents.defaults.systemAgent.agentId.",
                ),
              );
            }

            const params = {
              name,
              declarationKey,
              displayName,
              description,
              ...(declarationKey && cmd.getOptionValueSource("disabled") !== "cli"
                ? {}
                : { enabled: !opts.disabled }),
              deleteAfterRun: opts.deleteAfterRun ? true : opts.keepAfterRun ? false : undefined,
              agentId,
              sessionKey,
              schedule,
              ...executionPolicy,
              ...(pacingMin || pacingMax
                ? {
                    pacing: {
                      ...(pacingMin ? { min: pacingMin } : {}),
                      ...(pacingMax ? { max: pacingMax } : {}),
                    },
                  }
                : {}),
              trigger,
              sessionTarget,
              wakeMode,
              payload: resolvedPayload,
              delivery: deliveryMode
                ? {
                    mode: deliveryMode,
                    ...deliveryPolicy,
                    channel:
                      hasWebhook ||
                      (deliveryPolicy.target === "owner" &&
                        cmd.getOptionValueSource("channel") !== "cli")
                        ? undefined
                        : normalizeOptionalString(opts.channel),
                    to: hasWebhook ? webhookUrl : normalizeOptionalString(opts.to),
                    threadId: hasWebhook ? undefined : threadId,
                    accountId: hasWebhook ? undefined : accountId,
                    bestEffort: opts.bestEffortDeliver ? true : undefined,
                  }
                : undefined,
            };

            const res = await callGatewayFromCli("cron.add", opts, params);
            printCronJson(res);
            if (declarationKey && isRecord(res) && res.created === false && isRecord(res.job)) {
              const job = res.job;
              const resolvedSession =
                sessionSource === "cli"
                  ? resolveCronCurrentSessionTarget({
                      sessionTarget,
                      sessionKey:
                        opts.sessionKey === undefined && job.sessionTarget === "current"
                          ? normalizeOptionalString(job.sessionKey)
                          : sessionKey,
                    })
                  : undefined;
              const explicitWake = cmd.getOptionValueSource("wake") === "cli";
              const deletionFlag = params.deleteAfterRun
                ? "--delete-after-run"
                : "--keep-after-run";
              warnUnappliedDeclarationOptions(
                job,
                [
                  { flag: "--name", value: name },
                  {
                    flag: "--description",
                    value: typeof opts.description === "string" ? (description ?? "") : undefined,
                    editArgs: description ? undefined : "--description=",
                  },
                  {
                    flag: "--session",
                    value: resolvedSession,
                    editArgs:
                      resolvedSession && !resolvedSession.startsWith("session:")
                        ? `--session ${resolvedSession}`
                        : undefined,
                  },
                  {
                    flag: "--session-key",
                    value: typeof opts.sessionKey === "string" ? (sessionKey ?? "") : undefined,
                    editArgs: sessionKey ? undefined : "--clear-session-key",
                  },
                  {
                    flag: "--wake",
                    value: explicitWake ? wakeMode : undefined,
                    editArgs: `--wake ${wakeMode}`,
                  },
                  {
                    flag: deletionFlag,
                    value: params.deleteAfterRun,
                    editArgs: deletionFlag,
                  },
                ],
                opts,
              );
            }
            await warnIfCronSchedulerDisabled(opts);
          } catch (err) {
            handleCronCliError(err);
          }
        },
      ),
  );
}
