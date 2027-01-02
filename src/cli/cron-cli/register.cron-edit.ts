import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  readNonBlankString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import type { CronJob } from "../../cron/types.js";
import { normalizeHttpWebhookUrl } from "../../cron/webhook-url.js";
import { defaultRuntime } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import type { GatewayRpcOpts } from "../gateway-rpc.js";
import { addGatewayClientOptions, callGatewayFromCli } from "../gateway-rpc.js";
import { parseDurationMs } from "../parse-duration.js";
import { CronCliError } from "./cron-cli-error.js";
import { parseCronCommandArgv } from "./input-options.js";
import { isUnknownCronGetMethodError, listCronJobsFromGateway } from "./list-jobs.js";
import { createCronOutputCommand } from "./output-mode.js";
import {
  parseCronDeliveryPolicyOptions,
  registerCronMutationOptions,
  resolveCronExecutionPolicyOptions,
} from "./register.cron-options.js";
import { resolveCronEditSchedule } from "./schedule-options.js";
import {
  assertCronCliJobSpec,
  assertCronTimeoutSupported,
  buildCronCommandShellArgvForGateway,
  parseCronCommandEnv,
  parseCronNoOutputTimeoutOption,
  parseCronStringList,
  parseCronThinkingOption,
  requireCronAgentId,
  getCronChannelOptions,
  handleCronCliError,
  parseCronIntegerOption,
  parseCronStringOption,
  warnIfCronSchedulerDisabled,
  requireCronJobId,
} from "./shared.js";
import { normalizeCronSessionTargetOption, parseCronThreadIdOption } from "./thread-id-shared.js";
import { readCronPayloadScript, readCronTriggerScript } from "./trigger-options.js";

function assignIf(target: Record<string, unknown>, key: string, value: unknown) {
  if (value !== undefined) {
    target[key] = value;
  }
}

function parseClearableString(value: unknown, clear: unknown, flag: string) {
  const parsed = parseCronStringOption(value, `--${flag}`);
  if (parsed && clear) {
    throw new CronCliError(`Use --${flag} or --clear-${flag}, not both`);
  }
  return clear ? null : parsed;
}

type CronJobForEdit = CronJob & { configRevision?: string };
type CronEditOptions = GatewayRpcOpts &
  Parameters<typeof resolveCronEditSchedule>[0] &
  Record<string, unknown>;

async function readCronJobForEdit(opts: GatewayRpcOpts, id: string): Promise<CronJobForEdit> {
  try {
    return (await callGatewayFromCli("cron.get", opts, { id })) as CronJobForEdit;
  } catch (error) {
    if (!isUnknownCronGetMethodError(error)) {
      throw error;
    }
    const inventory = await listCronJobsFromGateway(
      opts,
      { includeDisabled: true },
      { allowLegacyUnversionedPagination: true },
    );
    const existing = inventory.jobs.find((job) => job.id === id);
    if (!existing) {
      throw new CronCliError(`unknown automation id: ${id}`, { cause: error });
    }
    return existing;
  }
}

export function registerCronEditCommand(cron: Command) {
  addGatewayClientOptions(
    registerCronMutationOptions(
      createCronOutputCommand(cron, "edit")
        .description("Edit an automation (patch fields)")
        .argument("<id>", "Job id"),
      "edit",
    )
      .option("--clear-display-name", "Restore the stable name in list and detail views", false)
      .option("--enable", "Enable job", false)
      .option("--disable", "Disable job", false)
      .option("--clear-agent", "Unset agent and use default", false)
      .option("--clear-session-key", "Unset session key", false)
      .option("--clear-pacing", "Remove dynamic-cadence bounds", false)
      .option("--clear-active-hours", "Remove the entire execution window", false)
      .option("--clear-access", "Remove the per-job Access selection", false)
      .option("--clear-idle-only", "Remove the per-job idle-only policy", false)
      .option("--clear-trigger", "Remove the condition trigger", false)
      .option(
        "--clear-thinking",
        "Remove the per-job thinking override (restore normal cron thinking precedence)",
        false,
      )
      .option("--clear-fallbacks", "Remove per-job fallback override", false)
      .option(
        "--clear-model",
        "Remove the per-job model override (restore normal cron model precedence)",
        false,
      )
      .option("--no-light-context", "Disable lightweight bootstrap context for agent jobs")
      .option("--clear-tools", "Remove tool allow-list (use all tools)", false)
      .option("--clear-channel", "Unset the delivery channel", false)
      .option("--clear-to", "Unset the delivery destination", false)
      .option("--clear-thread-id", "Unset the Telegram forum topic thread id", false)
      .option("--clear-account", "Unset the per-job delivery account override", false)
      .option("--clear-delivery-target", "Remove dynamic owner targeting", false)
      .option("--clear-direct-policy", "Remove the per-job direct-message policy", false)
      .option("--no-best-effort-deliver", "Fail job when delivery fails")
      .option("--failure-alert", "Enable failure alerts for this job")
      .option("--no-failure-alert", "Disable failure alerts for this job")
      .option("--failure-alert-after <n>", "Alert after N consecutive job errors")
      .option(
        "--failure-alert-channel <channel>",
        `Failure alert channel (${getCronChannelOptions()})`,
      )
      .option("--failure-alert-to <dest>", "Failure alert destination")
      .option("--failure-alert-thread-id <id>", "Thread ID for failure alerts")
      .option("--failure-alert-cooldown <duration>", "Minimum time between alerts (e.g. 1h, 30m)")
      .option("--failure-alert-include-skipped", "Count consecutive skipped runs toward alerts")
      .option("--failure-alert-exclude-skipped", "Exclude skips except local-provider outages")
      .option("--failure-alert-mode <mode>", "Failure alert delivery mode (announce or webhook)")
      .option(
        "--failure-alert-account-id <id>",
        "Account ID for failure alert channel (multi-account setups)",
      )
      .option("--expected-config-revision <revision>", "Reviewed configRevision for --standalone")
      .action(async (idArg, opts: CronEditOptions) => {
        try {
          const id = requireCronJobId(idArg);
          if (opts.clearTools && opts.tools !== undefined) {
            throw new CronCliError("Use --tools or --clear-tools, not both");
          }
          const scriptPath = parseCronStringOption(opts.script, "--script", readNonBlankString);
          const commandShell = parseCronStringOption(opts.command, "--command", readNonBlankString);
          const commandCwd = parseCronStringOption(
            opts.commandCwd,
            "--command-cwd",
            readNonBlankString,
          );
          let existingJobPromise: Promise<CronJobForEdit> | undefined;
          let expectedConfigRevision: string | undefined;
          const readExistingCronJob = async (): Promise<CronJobForEdit> => {
            const existing = await (existingJobPromise ??= readCronJobForEdit(opts, id));
            if (typeof existing.configRevision === "string") {
              expectedConfigRevision = existing.configRevision;
            }
            return existing;
          };
          const sessionTarget = normalizeCronSessionTargetOption(opts.session);
          if (typeof opts.session === "string" && !sessionTarget) {
            throw new CronCliError("--session must be main, isolated, current, or session:<id>");
          }
          const systemEvent = readStringValue(opts.systemEvent);
          const message = readStringValue(opts.message);
          const initialPayloadKind = systemEvent
            ? "systemEvent"
            : scriptPath
              ? "script"
              : commandShell || opts.commandArgv
                ? "command"
                : message
                  ? "agentTurn"
                  : undefined;
          if (sessionTarget && initialPayloadKind) {
            await assertCronCliJobSpec({ sessionTarget, payload: { kind: initialPayloadKind } });
          }
          const threadId = parseCronThreadIdOption(opts.threadId);
          const deliveryFields = [
            {
              flag: "channel",
              key: "channel",
              value: readStringValue(opts.channel),
              clear: opts.clearChannel,
            },
            { flag: "to", key: "to", value: readStringValue(opts.to), clear: opts.clearTo },
            { flag: "thread-id", key: "threadId", value: threadId, clear: opts.clearThreadId },
            {
              flag: "account",
              key: "accountId",
              value: readStringValue(opts.account),
              clear: opts.clearAccount,
            },
          ] as const;
          if (
            sessionTarget === "main" &&
            systemEvent !== undefined &&
            deliveryFields.some(({ value }) => value !== undefined)
          ) {
            throw new CronCliError(
              "--channel, --to, --account, and --thread-id require an agentTurn job or a non-main command or script job with delivery.",
            );
          }
          const webhookUrl =
            typeof opts.webhook === "string"
              ? (normalizeHttpWebhookUrl(opts.webhook) ?? undefined)
              : undefined;
          if (typeof opts.webhook === "string" && !webhookUrl) {
            throw new CronCliError("--webhook must be a valid http(s) URL");
          }
          const hasWebhookDelivery = Boolean(webhookUrl);
          const deliveryModeFlagCount = [
            Boolean(opts.announce),
            typeof opts.deliver === "boolean",
            hasWebhookDelivery,
          ].filter(Boolean).length;
          if (deliveryModeFlagCount > 1) {
            throw new CronCliError("Choose at most one of --announce, --no-deliver, or --webhook.");
          }
          const triggerScriptPath = parseCronStringOption(
            opts.triggerScript,
            "--trigger-script",
            readNonBlankString,
          );
          if (opts.clearTrigger && (triggerScriptPath || opts.triggerOnce)) {
            throw new CronCliError("Use --clear-trigger or trigger options, not both");
          }
          const triggerScript = triggerScriptPath
            ? await readCronTriggerScript(triggerScriptPath)
            : undefined;
          const patch: Record<string, unknown> = await resolveCronExecutionPolicyOptions(
            opts,
            readExistingCronJob,
          );
          assignIf(patch, "name", readStringValue(opts.name));
          assignIf(
            patch,
            "displayName",
            parseClearableString(opts.displayName, opts.clearDisplayName, "display-name"),
          );
          assignIf(patch, "description", readStringValue(opts.description));
          for (const [key, on, off, flags] of [
            ["enabled", opts.enable, opts.disable, "--enable or --disable"],
            [
              "deleteAfterRun",
              opts.deleteAfterRun,
              opts.keepAfterRun,
              "--delete-after-run or --keep-after-run",
            ],
          ] as const) {
            if (on && off) {
              throw new CronCliError(`Choose ${flags}, not both`);
            }
            if (on || off) {
              patch[key] = Boolean(on);
            }
          }
          assignIf(patch, "sessionTarget", sessionTarget);
          if (typeof opts.wake === "string") {
            const wakeMode = opts.wake.trim();
            if (wakeMode !== "now" && wakeMode !== "next-heartbeat") {
              throw new CronCliError("--wake must be now or next-heartbeat");
            }
            patch.wakeMode = wakeMode;
          }
          const agentId = parseClearableString(opts.agent, opts.clearAgent, "agent");
          assignIf(patch, "agentId", agentId ? requireCronAgentId(agentId) : agentId);
          assignIf(
            patch,
            "sessionKey",
            parseClearableString(opts.sessionKey, opts.clearSessionKey, "session-key"),
          );

          const pacingMin = parseCronStringOption(opts.pacingMin, "--pacing-min");
          const pacingMax = parseCronStringOption(opts.pacingMax, "--pacing-max");
          const hasPacing = pacingMin !== undefined || pacingMax !== undefined;
          if (opts.clearPacing && hasPacing) {
            throw new CronCliError("Use --clear-pacing or pacing bounds, not both");
          }
          if (opts.clearPacing) {
            patch.pacing = null;
          } else if (hasPacing) {
            const existing = await readExistingCronJob();
            patch.pacing = {
              ...existing.pacing,
              ...(pacingMin ? { min: pacingMin } : {}),
              ...(pacingMax ? { max: pacingMax } : {}),
            };
          }
          if (opts.clearTrigger) {
            patch.trigger = null;
          } else if (triggerScript !== undefined || opts.triggerOnce) {
            const { trigger } = await readExistingCronJob();
            if (triggerScript === undefined && !trigger) {
              throw new CronCliError(
                "--trigger-once requires an existing trigger or --trigger-script",
              );
            }
            patch.trigger = {
              ...trigger,
              ...(triggerScript !== undefined ? { script: triggerScript } : {}),
              ...(opts.triggerOnce ? { once: true } : {}),
            };
          }

          assignIf(patch, "schedule", await resolveCronEditSchedule(opts, readExistingCronJob));

          const deliveryPolicy = parseCronDeliveryPolicyOptions(opts);
          const hasDeliveryPolicy = Object.keys(deliveryPolicy).length > 0;
          const hasSystemEventPatch = systemEvent !== undefined;
          const commandArgv = parseCronCommandArgv(opts.commandArgv);
          const commandEnv = parseCronCommandEnv(opts.commandEnv);
          if (commandShell && commandArgv) {
            throw new CronCliError(
              "Pass command payload either with --command or --command-argv, not both.",
            );
          }
          for (const [flag, value, clear] of [
            ["model", opts.model, opts.clearModel],
            ["thinking", opts.thinking, opts.clearThinking],
            ["fallbacks", opts.fallbacks, opts.clearFallbacks],
          ] as const) {
            if (typeof value === "string" && clear) {
              throw new CronCliError(`Use --${flag} or --clear-${flag}, not both`);
            }
          }
          const model = opts.clearModel ? null : normalizeOptionalString(opts.model);
          const thinking = opts.clearThinking ? null : normalizeOptionalString(opts.thinking);
          const fallbacks = opts.clearFallbacks
            ? null
            : parseCronStringList(readStringValue(opts.fallbacks));
          const toolsAllow = opts.clearTools ? ["*"] : parseCronStringList(opts.tools);
          const timeoutSeconds = parseCronIntegerOption(
            opts.timeoutSeconds,
            "--timeout-seconds",
            "non-negative",
          );
          const hasTimeoutSeconds = timeoutSeconds !== undefined;
          const noOutputTimeoutSeconds = parseCronNoOutputTimeoutOption(opts);
          const outputMaxBytes = parseCronIntegerOption(opts.outputMaxBytes, "--output-max-bytes");
          const scriptTimeoutSeconds = parseCronIntegerOption(
            opts.scriptTimeoutSeconds,
            "--script-timeout-seconds",
          );
          const scriptToolBudget = parseCronIntegerOption(
            opts.scriptToolBudget,
            "--script-tool-budget",
          );

          const hasDeliveryModeFlag = deliveryModeFlagCount > 0;
          const changesRecipient = Boolean(
            normalizeOptionalString(opts.to) || threadId || webhookUrl,
          );
          const hasDeliveryTarget = deliveryFields.some(
            ({ value, clear }) => value !== undefined || clear,
          );
          const hasBestEffort = typeof opts.bestEffortDeliver === "boolean";
          if (hasWebhookDelivery && hasDeliveryTarget) {
            throw new CronCliError("--webhook cannot be combined with chat delivery options.");
          }
          for (const { flag, value, clear } of deliveryFields) {
            if (value !== undefined && clear) {
              throw new CronCliError(`Use --${flag} or --clear-${flag}, not both`);
            }
          }

          const commandInput = readStringValue(opts.commandInput);
          const hasCommandSpecificPayloadField = [
            commandShell,
            commandArgv,
            commandCwd,
            commandInput,
            opts.commandEnv,
            noOutputTimeoutSeconds,
            outputMaxBytes,
          ].some((value) => value !== undefined);
          const hasAgentTurnSpecificPayloadField =
            [message, model, fallbacks, thinking].some((value) => value !== undefined) ||
            [opts.lightContext, opts.skipIfScratchEmpty, opts.includeReasoning].some(
              (value) => typeof value === "boolean",
            );
          const hasScriptSpecificPayloadField = [
            scriptPath,
            scriptTimeoutSeconds,
            scriptToolBudget,
          ].some((value) => value !== undefined);
          if (hasTimeoutSeconds && hasScriptSpecificPayloadField) {
            assertCronTimeoutSupported("script");
          }
          if (hasTimeoutSeconds && hasSystemEventPatch) {
            assertCronTimeoutSupported("systemEvent");
          }
          const requestedPayloadKinds = (
            [
              ["systemEvent", hasSystemEventPatch],
              ["agentTurn", hasAgentTurnSpecificPayloadField],
              ["command", hasCommandSpecificPayloadField],
              ["script", hasScriptSpecificPayloadField],
            ] as const
          )
            .filter(([, requested]) => requested)
            .map(([kind]) => kind);
          let payloadKind: CronJob["payload"]["kind"] | undefined = requestedPayloadKinds[0];
          if (
            requestedPayloadKinds.length === 0 &&
            (hasTimeoutSeconds || toolsAllow !== undefined)
          ) {
            const existingJob = await readExistingCronJob();
            payloadKind = existingJob.payload.kind;
            if (hasTimeoutSeconds) {
              assertCronTimeoutSupported(payloadKind);
            }
          } else if (requestedPayloadKinds.length > 1) {
            throw new CronCliError("Choose at most one payload change");
          }
          for (const [key, flag] of [
            ["skipIfScratchEmpty", "skip-if-scratch-empty"],
            ["includeReasoning", "include-reasoning"],
          ] as const) {
            if (
              typeof opts[key] === "boolean" &&
              message === undefined &&
              (await readExistingCronJob()).payload.kind !== "agentTurn"
            ) {
              throw new CronCliError(
                `--${flag}/--no-${flag} require an agentTurn job or --message`,
              );
            }
          }
          let droppedEnvKeys: string[] = [];
          let payload: Record<string, unknown> | undefined;
          if (payloadKind === "systemEvent") {
            payload = { kind: "systemEvent" };
            assignIf(payload, "text", systemEvent);
          } else if (payloadKind === "agentTurn") {
            payload = { kind: "agentTurn" };
            assignIf(payload, "message", message);
            assignIf(payload, "model", model);
            assignIf(payload, "fallbacks", fallbacks);
            assignIf(
              payload,
              "thinking",
              thinking === null ? null : parseCronThinkingOption(thinking),
            );
            assignIf(payload, "timeoutSeconds", timeoutSeconds);
            assignIf(payload, "lightContext", opts.lightContext);
            assignIf(payload, "skipIfScratchEmpty", opts.skipIfScratchEmpty);
            assignIf(payload, "includeReasoning", opts.includeReasoning);
          } else if (payloadKind === "command") {
            payload = {
              kind: "command",
              argv:
                commandArgv ??
                (commandShell
                  ? await buildCronCommandShellArgvForGateway(commandShell, opts)
                  : undefined),
              cwd: commandCwd,
              env: commandEnv,
              input: commandInput,
              timeoutSeconds,
              noOutputTimeoutSeconds,
              outputMaxBytes,
            };
            if (commandEnv) {
              const existing = (await readExistingCronJob().catch(() => undefined))?.payload;
              getAsyncWorkSignal()?.throwIfAborted();
              const stored = existing?.kind === "command" ? Object.keys(existing.env ?? {}) : [];
              droppedEnvKeys = stored.filter((key) => !Object.hasOwn(commandEnv, key));
            }
          } else if (payloadKind === "script") {
            payload = { kind: "script" };
            if (scriptPath) {
              payload.script = await readCronPayloadScript(scriptPath);
            }
            assignIf(payload, "timeoutSeconds", scriptTimeoutSeconds);
            assignIf(payload, "toolBudget", scriptToolBudget);
          }
          if (payload) {
            assignIf(payload, "toolsAllow", toolsAllow);
            patch.payload = payload;
          }

          if (hasDeliveryModeFlag || hasDeliveryTarget || hasBestEffort || hasDeliveryPolicy) {
            const delivery: Record<string, unknown> = { ...deliveryPolicy };
            if (hasDeliveryModeFlag) {
              delivery.mode = hasWebhookDelivery
                ? "webhook"
                : opts.announce || opts.deliver === true
                  ? "announce"
                  : "none";
            } else if (opts.bestEffortDeliver === true) {
              delivery.mode = "announce";
            }
            if (hasWebhookDelivery) {
              delivery.to = webhookUrl;
            } else {
              for (const { key, value, clear } of deliveryFields) {
                if (clear || value !== undefined) {
                  delivery[key] = clear
                    ? null
                    : typeof value === "number"
                      ? value
                      : normalizeOptionalString(value);
                }
              }
            }
            if (hasBestEffort) {
              delivery.bestEffort = opts.bestEffortDeliver;
            }
            if (hasDeliveryPolicy || changesRecipient) {
              const existing = await readExistingCronJob();
              if (deliveryPolicy.target === "owner") {
                delivery.to = null;
                delivery.threadId = null;
                if (delivery.mode === undefined && existing.delivery?.mode === "webhook") {
                  delivery.mode = "announce";
                }
              } else if (existing.delivery?.target === "owner" && changesRecipient) {
                delivery.target = null;
              }
              const mode = delivery.mode ?? existing.delivery?.mode;
              if (deliveryPolicy.target === "owner" || deliveryPolicy.directPolicy != null) {
                const resolvedSessionTarget = sessionTarget ?? existing.sessionTarget;
                if (
                  hasSystemEventPatch ||
                  (resolvedSessionTarget === "main" &&
                    (payloadKind ?? existing.payload.kind) !== "agentTurn")
                ) {
                  throw new CronCliError(
                    "--delivery-target/--direct-policy require an agentTurn job or a non-main job with chat delivery",
                  );
                }
                if (mode === "webhook") {
                  throw new CronCliError(
                    "--direct-policy requires chat delivery; use --announce or --no-deliver",
                  );
                }
              }
            }
            patch.delivery = delivery;
          }

          const hasFailureAlertIncludeSkipped =
            typeof opts.failureAlertIncludeSkipped === "boolean";
          const hasFailureAlertExcludeSkipped =
            typeof opts.failureAlertExcludeSkipped === "boolean";
          if (hasFailureAlertIncludeSkipped && hasFailureAlertExcludeSkipped) {
            throw new CronCliError(
              "Use either --failure-alert-include-skipped or --failure-alert-exclude-skipped.",
            );
          }
          const alertTextFields = [
            ["channel", opts.failureAlertChannel, normalizeOptionalLowercaseString],
            ["threadId", opts.failureAlertThreadId, normalizeOptionalString],
            ["to", opts.failureAlertTo, normalizeOptionalString],
            ["accountId", opts.failureAlertAccountId, normalizeOptionalString],
          ] as const;
          const hasSkippedPolicy = hasFailureAlertIncludeSkipped || hasFailureAlertExcludeSkipped;
          const hasFailureAlertFields =
            hasSkippedPolicy ||
            alertTextFields.some(([, value]) => typeof value === "string") ||
            [opts.failureAlertAfter, opts.failureAlertCooldown, opts.failureAlertMode].some(
              (value) => typeof value === "string",
            );
          if (opts.failureAlert === false) {
            if (hasFailureAlertFields) {
              throw new CronCliError(
                "Use --no-failure-alert alone (without failure-alert-* options).",
              );
            }
            patch.failureAlert = false;
          } else if (opts.failureAlert === true || hasFailureAlertFields) {
            const failureAlert: Record<string, unknown> = {};
            if (typeof opts.failureAlertAfter === "string") {
              failureAlert.after = parseCronIntegerOption(
                opts.failureAlertAfter,
                "--failure-alert-after",
              );
            }
            for (const [key, value, normalize] of alertTextFields) {
              if (typeof value === "string") {
                failureAlert[key] = normalize(value) ?? null;
              }
            }
            if (typeof opts.failureAlertCooldown === "string") {
              try {
                failureAlert.cooldownMs = parseDurationMs(opts.failureAlertCooldown);
              } catch {
                throw new CronCliError("Invalid --failure-alert-cooldown.");
              }
            }
            if (hasSkippedPolicy) {
              failureAlert.includeSkipped = hasFailureAlertIncludeSkipped;
            }
            if (typeof opts.failureAlertMode === "string") {
              const mode = normalizeOptionalLowercaseString(opts.failureAlertMode);
              if (mode !== "announce" && mode !== "webhook") {
                throw new CronCliError(
                  "Invalid --failure-alert-mode (must be 'announce' or 'webhook').",
                );
              }
              failureAlert.mode = mode;
            }
            patch.failureAlert = failureAlert;
          }

          if (opts.standalone) {
            if (Object.keys(patch).length) {
              throw new CronCliError("Use --standalone by itself. Save other edits separately.");
            }
            expectedConfigRevision = readNonBlankString(opts.expectedConfigRevision);
            if (!expectedConfigRevision) {
              throw new CronCliError(
                "Review the automation with 'openclaw automations get <id>' and pass its configRevision with --expected-config-revision.",
              );
            }
          } else if (opts.expectedConfigRevision !== undefined) {
            throw new CronCliError("Use --expected-config-revision only with --standalone.");
          }
          const { warning, ...res } = await callGatewayFromCli("cron.update", opts, {
            id,
            ...(opts.standalone ? { standalone: true } : {}),
            patch,
            ...(expectedConfigRevision !== undefined ? { expectedConfigRevision } : {}),
          });
          defaultRuntime.writeJson(res);
          if (typeof warning === "string" && warning) {
            defaultRuntime.error(`warning: ${warning}`);
          }
          if (droppedEnvKeys.length > 0) {
            defaultRuntime.error(
              `warning: --command-env replaces the whole command environment; removed ${droppedEnvKeys.join(", ")}. Repeat every variable you want to keep.`,
            );
          }
          await warnIfCronSchedulerDisabled(opts);
        } catch (err) {
          handleCronCliError(err);
        }
      }),
  );
}
