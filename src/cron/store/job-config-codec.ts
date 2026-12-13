import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { hashCronJobDefinition } from "../definition-hash.js";
import { PLUGIN_COMMAND_SCHEDULE_MESSAGE } from "../plugin-command-schedule.types.js";
import { stripCronPinnedExecGrant } from "../scheduled-tool-policy.js";
import { decodeCronStreamOperatorSource } from "../stream-operator-source.js";
import { parseCronStreamSandboxTarget } from "../stream-sandbox-target.js";
import type { CronStoredJob, CronStoreFile } from "../types.js";
import {
  decodeCronJobConfig as decodeDeliveryConfig,
  deliveryToJson,
  hasCanonicalCronDeliveryMode,
} from "./delivery-codec.js";

export function stripJobRuntimeFields(job: CronStoreFile["jobs"][number]): Record<string, unknown> {
  const {
    requiresOperatorSource,
    streamSandbox: rawStreamSandbox,
    streamOperatorSource: rawStreamOperatorSource,
    runtimeAuthority: _runtimeAuthority,
    runtimeAuthorityRecoveryRequired: _runtimeAuthorityRecoveryRequired,
    state: _state,
    updatedAtMs: _updatedAtMs,
    ...rest
  } = job;
  const streamSandbox = parseCronStreamSandboxTarget(rawStreamSandbox);
  if (rawStreamSandbox !== undefined && (!streamSandbox || job.schedule.kind !== "stream")) {
    throw new Error(`Cannot persist invalid sandbox stream target for cron job ${job.id}`);
  }
  const payload = isRecord(rest.payload) ? rest.payload : undefined;
  const toolsAllow = Array.isArray(payload?.toolsAllow)
    ? payload.toolsAllow.filter((tool): tool is string => typeof tool === "string")
    : undefined;
  const storedToolsAllow = stripCronPinnedExecGrant({
    toolsAllow,
    toolsAllowExact: payload?.kind === "agentTurn" && payload.toolsAllowExact === true,
    requirement: rest.toolsAllowExecTargetRequirement,
  });
  if (
    rest.pluginCommand !== undefined &&
    (payload?.kind !== "agentTurn" || payload.message !== PLUGIN_COMMAND_SCHEDULE_MESSAGE)
  ) {
    throw new Error(
      `Cannot persist plugin command cron job ${job.id} without its reserved payload`,
    );
  }
  // Runtime state and authority have separate owners; JSON is canonical for config.
  return {
    ...rest,
    // Older releases must hold this job, not use the previous chat’s account.
    ...(rest.useTransferredOwnerAccount ? { ownerTransferPending: true } : {}),
    ...(rawStreamOperatorSource !== undefined
      ? { streamOperatorSource: decodeCronStreamOperatorSource(rawStreamOperatorSource) }
      : {}),
    ...(streamSandbox
      ? { streamSandbox, schedule: { ...job.schedule, kind: "sandbox-stream" } }
      : {}),
    ...(payload && storedToolsAllow
      ? { payload: { ...payload, toolsAllow: storedToolsAllow } }
      : {}),
    // Older readers must quarantine the script rather than force-run it with ambient authority.
    ...(requiresOperatorSource && payload
      ? { payload: { ...payload, kind: "operatorScript", toolsAllow: storedToolsAllow } }
      : {}),
    // Follow the command-schedule envelope: older readers quarantine an unknown kind
    // instead of silently running an Access-constrained job with inherited Access.
    ...(payload?.kind === "agentTurn" &&
    (payload.scribeReaders !== undefined ||
      payload.toolsAllowExact === true ||
      rest.cyberAccessProgram !== undefined) &&
    rest.pluginCommand === undefined
      ? {
          payload: {
            ...payload,
            ...(storedToolsAllow ? { toolsAllow: storedToolsAllow } : {}),
            kind:
              payload.scribeReaders !== undefined
                ? "readerAgentTurn"
                : payload.toolsAllowExact === true
                  ? "exactAgentTurn"
                  : "accessAgentTurn",
          },
        }
      : {}),
    // Hosts without command schedules quarantine this unknown kind as invalid-payload. A
    // persisted agentTurn would instead run there as an unbounded ordinary model prompt.
    ...(rest.pluginCommand !== undefined
      ? { payload: { kind: "pluginCommand", toolsAllow: storedToolsAllow ?? toolsAllow } }
      : {}),
    ...(rest.delivery && hasCanonicalCronDeliveryMode(rest.delivery)
      ? { delivery: deliveryToJson(rest.delivery) }
      : {}),
    state: {},
  };
}

export function resolveCronJobGrantDefinitionRevision(job: CronStoredJob): string {
  // Match job_json: drop ordinary undefined fields after deliveryToJson has
  // encoded meaningful explicit destination clears as null.
  const storedDefinition = safeParseJsonRecord(JSON.stringify(stripJobRuntimeFields(job)));
  if (!storedDefinition) {
    throw new Error(`Cannot canonicalize cron job ${job.id} for grant revision`);
  }
  const {
    enabled: _enabled,
    state: _state,
    ownerProfileId: _ownerProfileId,
    pendingOwnerProfileId: _offer,
    ownerTransferPending: _ownerTransferPending,
    ...definition
  } = storedDefinition;
  return hashCronJobDefinition(definition);
}

/** Restore supported runtime config without changing the marker retained for recovery. */
export function decodeStoredCronJobConfig(
  jobJson: Record<string, unknown>,
): Record<string, unknown> {
  const schedule = isRecord(jobJson.schedule) ? jobJson.schedule : undefined;
  const payload = isRecord(jobJson.payload) ? jobJson.payload : undefined;
  const streamSandbox = parseCronStreamSandboxTarget(jobJson.streamSandbox);
  const config = decodeDeliveryConfig(jobJson);
  if (jobJson.useTransferredOwnerAccount === true) {
    delete config.ownerTransferPending;
  }
  return {
    ...config,
    ...(jobJson.streamOperatorSource !== undefined
      ? { streamOperatorSource: decodeCronStreamOperatorSource(jobJson.streamOperatorSource) }
      : {}),
    ...(payload?.kind === "operatorScript"
      ? { payload: { ...payload, kind: "script" }, requiresOperatorSource: true }
      : {}),
    ...(schedule?.kind === "sandbox-stream" && streamSandbox
      ? { schedule: { ...schedule, kind: "stream" }, streamSandbox }
      : {}),
    ...((payload?.kind === "accessAgentTurn" && jobJson.cyberAccessProgram !== undefined) ||
    (payload?.kind === "readerAgentTurn" && isRecord(payload.scribeReaders)) ||
    (payload?.kind === "exactAgentTurn" && payload.toolsAllowExact === true)
      ? { payload: { ...payload, kind: "agentTurn" } }
      : {}),
    // Only the private envelope selects the reserved runner; without it the row stays invalid.
    ...(payload?.kind === "pluginCommand" && isRecord(jobJson.pluginCommand)
      ? {
          payload: {
            kind: "agentTurn",
            message: PLUGIN_COMMAND_SCHEDULE_MESSAGE,
            ...(payload.toolsAllow === undefined ? {} : { toolsAllow: payload.toolsAllow }),
          },
        }
      : {}),
  };
}

/** Keep legacy creator authority in the runtime projection until Doctor persists the owner. */
export function decodeRuntimeCronJobConfig(
  jobJson: Record<string, unknown>,
): Record<string, unknown> {
  const config = decodeStoredCronJobConfig(jobJson);
  const actor = isRecord(config.createdActor) ? config.createdActor : undefined;
  if (
    config.ownerProfileId == null &&
    actor?.type === "human" &&
    actor.source === "profile" &&
    typeof actor.id === "string" &&
    actor.id.trim()
  ) {
    config.ownerProfileId = actor.id;
  }
  return config;
}
