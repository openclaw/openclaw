import {
  normalizeOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { sanitizeAgentId } from "../../routing/session-key.js";
import { defaultRuntime } from "../../runtime.js";
import type { GatewayRpcOpts } from "../gateway-rpc.js";
import { addGatewayClientOptions, callGatewayFromCli } from "../gateway-rpc.js";
import { CronCliError } from "./cron-cli-error.js";
import { listCronJobsFromGateway } from "./list-jobs.js";
import { createCronOutputCommand } from "./output-mode.js";
import {
  assertCronAgentTurnOnlyBooleanFlags,
  assertCronNonBlankFlags,
  parseCronCommonPayloadOptions,
  parseCronDeliveryModeOptions,
  parseCronDeliveryPolicyOptions,
  parseCronSessionTargetOption,
  parseCronWakeModeOption,
  registerCronMutationOptions,
  resolveCronDeleteAfterRunOption,
  resolveCronExecutionPolicyOptions,
} from "./register.cron-options.js";
import { resolveCronCreateScheduleFromArgs } from "./schedule-options.js";
import {
  assertCronCliJobSpec,
  assertCronTimeoutSupported,
  coerceCronDeliveryPreviews,
  enrichCronJsonWithStatus,
  handleCronCliError,
  parseCronStringOption,
  parseCronThinkingOption,
  printCronJson,
  printCronList,
  warnIfCronSchedulerDisabled,
} from "./shared.js";
import { parseCronThreadIdOption } from "./thread-id-shared.js";
import { readCronPayloadScript, readCronTriggerScript } from "./trigger-options.js";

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
            listParams.agentId = sanitizeAgentId(agentId);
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
          printCronList(res.jobs, defaultRuntime, { deliveryPreviews });
        } catch (err) {
          handleCronCliError(err);
        }
      }),
  );
}

function resolvePositionalOrFlag(
  optionValue: string | undefined,
  positionalValue: string | undefined,
  label: string,
): string {
  if (optionValue && positionalValue && optionValue !== positionalValue) {
    throw new CronCliError(
      `Pass the automation ${label} either positionally or with --${label}, not both.`,
    );
  }
  return optionValue ?? positionalValue ?? "";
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
            assertCronNonBlankFlags(opts, [
              ["commandCwd", "--command-cwd"],
              ["onExitCwd", "--on-exit-cwd"],
              ["streamCwd", "--stream-cwd"],
            ]);
            const hasScheduleFlag = ["at", "cron", "every", "onExit", "streamCommand"].some(
              (key) => typeof opts[key] === "string",
            );
            const positionalSchedule = hasScheduleFlag ? undefined : nameArg;
            const schedule = resolveCronCreateScheduleFromArgs({ ...opts, positionalSchedule });

            const wakeMode = parseCronWakeModeOption(opts.wake, "now");

            const rawAgentId = normalizeOptionalString(opts.agent);
            const agentId = rawAgentId ? sanitizeAgentId(rawAgentId) : undefined;

            const { explicitMode, hasWebhook, webhookUrl } = parseCronDeliveryModeOptions(
              opts,
              "add",
            );

            const resolvedPayload = await (async () => {
              const systemEvent = normalizeOptionalString(opts.systemEvent) ?? "";
              const payloadOpts = parseCronCommonPayloadOptions(opts, "add");
              const message = resolvePositionalOrFlag(
                readNonBlankString(opts.message),
                readNonBlankString(messageArg),
                "message",
              );
              const chosen = [
                systemEvent,
                message,
                payloadOpts.commandShell || payloadOpts.commandArgv,
                payloadOpts.scriptPath,
              ].filter(Boolean).length;
              if (chosen !== 1) {
                throw new CronCliError(
                  "Choose exactly one payload: --system-event, --message, --command, or --script",
                );
              }
              await assertCronAgentTurnOnlyBooleanFlags(opts, () => Boolean(message), "--message");
              if (systemEvent) {
                if (opts.timeoutSeconds !== undefined) {
                  assertCronTimeoutSupported("systemEvent");
                }
                return {
                  kind: "systemEvent" as const,
                  text: systemEvent,
                  ...(payloadOpts.toolsAllow ? { toolsAllow: payloadOpts.toolsAllow } : {}),
                };
              }
              if (payloadOpts.scriptPath) {
                if (opts.timeoutSeconds !== undefined) {
                  assertCronTimeoutSupported("script");
                }
                return {
                  kind: "script" as const,
                  ...payloadOpts.script,
                  toolsAllow: payloadOpts.toolsAllow,
                  script: await readCronPayloadScript(payloadOpts.scriptPath),
                };
              }
              if (payloadOpts.commandShell || payloadOpts.commandArgv) {
                return {
                  ...(await payloadOpts.buildCommandPayload()),
                  ...(payloadOpts.toolsAllow ? { toolsAllow: payloadOpts.toolsAllow } : {}),
                };
              }
              return {
                kind: "agentTurn" as const,
                message,
                model: normalizeOptionalString(opts.model),
                fallbacks: payloadOpts.fallbacks,
                thinking: parseCronThinkingOption(opts.thinking),
                timeoutSeconds: payloadOpts.timeoutSeconds,
                lightContext: opts.lightContext === true ? true : undefined,
                ...(typeof opts.skipIfScratchEmpty === "boolean"
                  ? { skipIfScratchEmpty: opts.skipIfScratchEmpty }
                  : {}),
                ...(typeof opts.includeReasoning === "boolean"
                  ? { includeReasoning: opts.includeReasoning }
                  : {}),
                toolsAllow: payloadOpts.toolsAllow,
              };
            })();

            const isDeliveryPayload = resolvedPayload.kind !== "systemEvent";
            const sessionTarget =
              parseCronSessionTargetOption(
                cmd.getOptionValueSource("session") === "cli" ? opts.session : undefined,
              ) ?? (isDeliveryPayload ? "isolated" : "main");
            const deleteAfterRun = resolveCronDeleteAfterRunOption(opts);

            await assertCronCliJobSpec({ sessionTarget, payload: resolvedPayload });
            const supportsChatDelivery =
              isDeliveryPayload &&
              (sessionTarget !== "main" || resolvedPayload.kind === "agentTurn");
            if (explicitMode && explicitMode !== "webhook" && !supportsChatDelivery) {
              throw new CronCliError(
                "--announce/--no-deliver require an agentTurn job or a non-main command or script job.",
              );
            }

            const accountId = normalizeOptionalString(opts.account);
            const threadId = parseCronThreadIdOption(opts.threadId);
            const hasChatDeliveryTarget =
              deliveryPolicy.target !== undefined ||
              deliveryPolicy.directPolicy !== undefined ||
              cmd.getOptionValueSource("channel") === "cli" ||
              typeof opts.to === "string" ||
              Boolean(accountId) ||
              typeof threadId === "number";

            if (hasChatDeliveryTarget && !supportsChatDelivery) {
              throw new CronCliError(
                "--channel, --to, --account, and --thread-id require an agentTurn job or a non-main command or script job with delivery.",
              );
            }
            if (hasWebhook && hasChatDeliveryTarget) {
              throw new CronCliError("--webhook cannot be combined with chat delivery options.");
            }

            const deliveryMode =
              explicitMode ??
              (supportsChatDelivery && (sessionTarget !== "main" || hasChatDeliveryTarget)
                ? "announce"
                : undefined);

            const name = resolvePositionalOrFlag(
              normalizeOptionalString(opts.name),
              hasScheduleFlag ? normalizeOptionalString(nameArg) : undefined,
              "name",
            );
            if (!name) {
              throw new CronCliError("Cron job name is required. Pass a name or --name <name>.");
            }

            const declarationKey = parseCronStringOption(opts.declarationKey, "--declaration-key");
            const displayName = parseCronStringOption(opts.displayName, "--display-name");
            const pacingMin = parseCronStringOption(opts.pacingMin, "--pacing-min");
            const pacingMax = parseCronStringOption(opts.pacingMax, "--pacing-max");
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
              description: normalizeOptionalString(opts.description),
              ...(declarationKey && cmd.getOptionValueSource("disabled") !== "cli"
                ? {}
                : { enabled: !opts.disabled }),
              deleteAfterRun,
              agentId,
              sessionKey: normalizeOptionalString(opts.sessionKey),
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
            await warnIfCronSchedulerDisabled(opts);
          } catch (err) {
            handleCronCliError(err);
          }
        },
      ),
  );
}
