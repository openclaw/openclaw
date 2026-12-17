import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  readNonBlankString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import type { CronJob } from "../../cron/types.js";
import { sanitizeAgentId } from "../../routing/session-key.js";
import { defaultRuntime } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import type { GatewayRpcOpts } from "../gateway-rpc.js";
import { addGatewayClientOptions, callGatewayFromCli } from "../gateway-rpc.js";
import { parseDurationMs } from "../parse-duration.js";
import { CronCliError } from "./cron-cli-error.js";
import { isUnknownCronGetMethodError, listCronJobsFromGateway } from "./list-jobs.js";
import { createCronOutputCommand } from "./output-mode.js";
import {
  assertCronAgentTurnOnlyBooleanFlags,
  assertCronNoSetClearConflict,
  parseCronCommonPayloadOptions,
  parseCronDeliveryModeOptions,
  parseCronDeliveryPolicyOptions,
  parseCronSessionTargetOption,
  parseCronWakeModeOption,
  registerCronMutationOptions,
  resolveCronBooleanPairOption,
  resolveCronDeleteAfterRunOption,
  resolveCronExecutionPolicyOptions,
} from "./register.cron-options.js";
import { resolveCronEditSchedule } from "./schedule-options.js";
import {
  assertCronCliJobSpec,
  assertCronTimeoutSupported,
  parseCronThinkingOption,
  getCronChannelOptions,
  handleCronCliError,
  parseCronIntegerOption,
  parseCronStringOption,
  warnIfCronSchedulerDisabled,
  requireCronJobId,
} from "./shared.js";
import { parseCronThreadIdOption } from "./thread-id-shared.js";
import { readCronPayloadScript, readCronTriggerScript } from "./trigger-options.js";

const omitUndefined = (entries: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined));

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
      .action(async (idArg, opts: CronEditOptions) => {
        try {
          const id = requireCronJobId(idArg);
          assertCronNoSetClearConflict("tools", opts.tools !== undefined, opts.clearTools);
          const scriptPath = parseCronStringOption(opts.script, "--script", readNonBlankString);
          const commandShell = parseCronStringOption(opts.command, "--command", readNonBlankString);
          parseCronStringOption(opts.commandCwd, "--command-cwd", readNonBlankString);
          let existingJobPromise: Promise<CronJobForEdit> | undefined;
          let expectedConfigRevision: string | undefined;
          const readExistingCronJob = async (): Promise<CronJobForEdit> => {
            const existing = await (existingJobPromise ??= readCronJobForEdit(opts, id));
            if (typeof existing.configRevision === "string") {
              expectedConfigRevision = existing.configRevision;
            }
            return existing;
          };
          const sessionTarget = parseCronSessionTargetOption(opts.session);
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
          const deliveryMode = parseCronDeliveryModeOptions(opts, "edit");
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
          Object.assign(
            patch,
            omitUndefined({
              name: readStringValue(opts.name),
              description: readStringValue(opts.description),
              enabled: resolveCronBooleanPairOption(
                opts.enable,
                opts.disable,
                "Choose --enable or --disable, not both",
              ),
              deleteAfterRun: resolveCronDeleteAfterRunOption(opts),
              sessionTarget,
              wakeMode: parseCronWakeModeOption(opts.wake),
            }),
          );
          for (const [patchKey, flag, raw, clear, transform] of [
            ["displayName", "display-name", opts.displayName, opts.clearDisplayName, undefined],
            ["agentId", "agent", opts.agent, opts.clearAgent, sanitizeAgentId],
            ["sessionKey", "session-key", opts.sessionKey, opts.clearSessionKey, undefined],
          ] as const) {
            const parsed = parseCronStringOption(raw, `--${flag}`);
            assertCronNoSetClearConflict(flag, Boolean(parsed), clear);
            if (parsed || clear) {
              patch[patchKey] = parsed ? (transform ? transform(parsed) : parsed) : null;
            }
          }

          const pacingMin = parseCronStringOption(opts.pacingMin, "--pacing-min");
          const pacingMax = parseCronStringOption(opts.pacingMax, "--pacing-max");
          const hasPacing = pacingMin !== undefined || pacingMax !== undefined;
          if (opts.clearPacing && hasPacing) {
            throw new CronCliError("Use --clear-pacing or pacing bounds, not both");
          }
          if (opts.clearPacing) {
            patch.pacing = null;
          } else if (hasPacing) {
            patch.pacing = {
              ...(await readExistingCronJob()).pacing,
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

          const schedule = await resolveCronEditSchedule(opts, readExistingCronJob);
          if (schedule !== undefined) {
            patch.schedule = schedule;
          }

          const deliveryPolicy = parseCronDeliveryPolicyOptions(opts);
          const hasDeliveryPolicy = Object.keys(deliveryPolicy).length > 0;
          const hasSystemEventPatch = systemEvent !== undefined;
          const payloadOpts = parseCronCommonPayloadOptions(opts, "edit");
          for (const [flag, value, clear] of [
            ["model", opts.model, opts.clearModel],
            ["thinking", opts.thinking, opts.clearThinking],
            ["fallbacks", opts.fallbacks, opts.clearFallbacks],
          ] as const) {
            assertCronNoSetClearConflict(flag, typeof value === "string", clear);
          }
          const model = opts.clearModel ? null : normalizeOptionalString(opts.model);
          const thinking = opts.clearThinking ? null : normalizeOptionalString(opts.thinking);
          const fallbacks = opts.clearFallbacks
            ? null
            : typeof opts.fallbacks === "string"
              ? payloadOpts.fallbacks
              : undefined;
          const toolsAllow = opts.clearTools ? ["*"] : payloadOpts.toolsAllow;
          const hasTimeoutSeconds = payloadOpts.timeoutSeconds !== undefined;

          const changesRecipient = Boolean(
            normalizeOptionalString(opts.to) || threadId !== undefined || deliveryMode.hasWebhook,
          );
          const hasDeliveryTarget = deliveryFields.some(
            ({ value, clear }) => value !== undefined || Boolean(clear),
          );
          if (deliveryMode.hasWebhook && hasDeliveryTarget) {
            throw new CronCliError("--webhook cannot be combined with chat delivery options.");
          }
          for (const { flag, value, clear } of deliveryFields) {
            assertCronNoSetClearConflict(flag, value !== undefined, clear);
          }

          const hasAgentTurnPatch =
            [message, model, fallbacks, thinking].some((value) => value !== undefined) ||
            [opts.lightContext, opts.skipIfScratchEmpty, opts.includeReasoning].some(
              (value) => typeof value === "boolean",
            );
          if (hasTimeoutSeconds && payloadOpts.hasScriptPatch) {
            assertCronTimeoutSupported("script");
          }
          if (hasTimeoutSeconds && hasSystemEventPatch) {
            assertCronTimeoutSupported("systemEvent");
          }
          const requestedPayloadKinds = (
            [
              ["systemEvent", hasSystemEventPatch],
              ["agentTurn", hasAgentTurnPatch],
              ["command", payloadOpts.hasCommandPatch],
              ["script", payloadOpts.hasScriptPatch],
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
          await assertCronAgentTurnOnlyBooleanFlags(
            opts,
            async () =>
              message !== undefined ||
              (await readExistingCronJob()).payload.kind === "agentTurn",
            "an agentTurn job or --message",
          );
          let droppedEnvKeys: string[] = [];
          let payload: Record<string, unknown> | undefined;
          if (payloadKind === "systemEvent") {
            payload = omitUndefined({
              kind: "systemEvent",
              text: systemEvent,
            });
          } else if (payloadKind === "agentTurn") {
            payload = omitUndefined({
              kind: "agentTurn",
              message,
              model,
              fallbacks,
              thinking: thinking === null ? null : parseCronThinkingOption(thinking),
              timeoutSeconds: payloadOpts.timeoutSeconds,
              lightContext: opts.lightContext,
              skipIfScratchEmpty: opts.skipIfScratchEmpty,
              includeReasoning: opts.includeReasoning,
            });
          } else if (payloadKind === "command") {
            payload = await payloadOpts.buildCommandPayload();
            const commandEnv = payloadOpts.commandEnv;
            if (commandEnv) {
              const existing = (await readExistingCronJob().catch(() => undefined))?.payload;
              getAsyncWorkSignal()?.throwIfAborted();
              const stored = existing?.kind === "command" ? Object.keys(existing.env ?? {}) : [];
              droppedEnvKeys = stored.filter((key) => !Object.hasOwn(commandEnv, key));
            }
          } else if (payloadKind === "script") {
            payload = omitUndefined({
              kind: "script",
              script: payloadOpts.scriptPath
                ? await readCronPayloadScript(payloadOpts.scriptPath)
                : undefined,
              ...payloadOpts.script,
            });
          }
          if (payload) {
            if (toolsAllow !== undefined) {
              payload.toolsAllow = toolsAllow;
            }
            patch.payload = payload;
          }

          if (
            deliveryMode.explicitMode !== undefined ||
            hasDeliveryTarget ||
            typeof opts.bestEffortDeliver === "boolean" ||
            hasDeliveryPolicy
          ) {
            const delivery = omitUndefined({
              ...deliveryPolicy,
              mode:
                deliveryMode.explicitMode ??
                (opts.bestEffortDeliver === true ? "announce" : undefined),
              bestEffort:
                typeof opts.bestEffortDeliver === "boolean" ? opts.bestEffortDeliver : undefined,
            });
            if (deliveryMode.hasWebhook) {
              delivery.to = deliveryMode.webhookUrl;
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

          const failureAlertIncludeSkipped = resolveCronBooleanPairOption(
            typeof opts.failureAlertIncludeSkipped === "boolean",
            typeof opts.failureAlertExcludeSkipped === "boolean",
            "Use either --failure-alert-include-skipped or --failure-alert-exclude-skipped.",
          );
          const alertTextFields = [
            ["channel", opts.failureAlertChannel, normalizeOptionalLowercaseString],
            ["threadId", opts.failureAlertThreadId, normalizeOptionalString],
            ["to", opts.failureAlertTo, normalizeOptionalString],
            ["accountId", opts.failureAlertAccountId, normalizeOptionalString],
          ] as const;
          const hasFailureAlertFields =
            failureAlertIncludeSkipped !== undefined ||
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
            const failureAlert = omitUndefined({
              after:
                typeof opts.failureAlertAfter === "string"
                  ? parseCronIntegerOption(opts.failureAlertAfter, "--failure-alert-after")
                  : undefined,
              includeSkipped: failureAlertIncludeSkipped,
            });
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

          const { warning, ...res } = await callGatewayFromCli("cron.update", opts, {
            id,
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
