import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { hashCronJobDefinition } from "../definition-hash.js";
import { GUEST_PAYLOAD_KINDS } from "../persisted-shape.js";
import { PLUGIN_COMMAND_SCHEDULE_MESSAGE } from "../plugin-command-schedule.types.js";
import { stripCronPinnedExecGrant } from "../scheduled-tool-policy.js";
import { parseCronStreamSandboxTarget } from "../stream-sandbox-target.js";
import type { CronStoredJob, CronStoreFile } from "../types.js";
import {
  decodeCronJobConfig as decodeDeliveryConfig,
  deliveryToJson,
  hasCanonicalCronDeliveryMode,
} from "./delivery-codec.js";
import { retireSavedCronLogin } from "./saved-login-retirement.js";

export function stripJobRuntimeFields(job: CronStoreFile["jobs"][number]): Record<string, unknown> {
  const {
    failureDeliveryIntent,
    streamSandbox: rawStreamSandbox,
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
  return {
    ...rest,
    ...(streamSandbox
      ? { streamSandbox, schedule: { ...job.schedule, kind: "sandbox-stream" } }
      : {}),
    ...(payload && storedToolsAllow
      ? { payload: { ...payload, toolsAllow: storedToolsAllow } }
      : {}),
    ...(rest.cyberAccessProgram !== undefined &&
    payload?.kind === "agentTurn" &&
    rest.pluginCommand === undefined
      ? {
          payload: {
            ...payload,
            ...(storedToolsAllow ? { toolsAllow: storedToolsAllow } : {}),
            kind: "accessAgentTurn",
          },
        }
      : {}),
    ...(rest.guestLimit && payload
      ? {
          payload: {
            ...payload,
            ...(storedToolsAllow ? { toolsAllow: storedToolsAllow } : {}),
            kind: payload.kind === "script" ? "guestScript" : "guestAgentTurn",
          },
        }
      : {}),
    ...(rest.pluginCommand !== undefined
      ? { payload: { kind: "pluginCommand", toolsAllow: storedToolsAllow ?? toolsAllow } }
      : {}),
    ...(rest.delivery && hasCanonicalCronDeliveryMode(rest.delivery)
      ? { delivery: deliveryToJson(rest.delivery, failureDeliveryIntent) }
      : {}),
    state: {},
  };
}

export function resolveCronJobGrantDefinitionRevision(
  job: CronStoredJob,
  saved?: string | null,
): string {
  const storedDefinition = safeParseJsonRecord(saved ?? JSON.stringify(stripJobRuntimeFields(job)));
  if (!storedDefinition) {
    throw new Error(`Cannot canonicalize cron job ${job.id} for grant revision`);
  }
  const {
    enabled: _enabled,
    state: _state,
    ownerProfileId: _ownerProfileId,
    pendingOwnerProfileId: _offer,
    ownerTransferPending: _ownerTransferPending,
    accessSource: _accessSource,
    guestLimit: _guestLimit,
    ...definition
  } = storedDefinition;
  if (isRecord(definition.delivery) && isRecord(definition.delivery.failureDestination)) {
    delete definition.delivery.failureDestination.failureDeliveryIntent;
  }
  return hashCronJobDefinition(definition);
}

export function decodeStoredCronJobConfig(
  jobJson: Record<string, unknown>,
): Record<string, unknown> {
  const schedule = isRecord(jobJson.schedule) ? jobJson.schedule : undefined;
  const payload = isRecord(jobJson.payload) ? jobJson.payload : undefined;
  const guestKind = GUEST_PAYLOAD_KINDS.get(payload?.kind);
  const streamSandbox = parseCronStreamSandboxTarget(jobJson.streamSandbox);
  const config = decodeDeliveryConfig(jobJson);
  return {
    ...config,
    ...(payload?.kind === "operatorScript" ? { payload: { ...payload, kind: "script" } } : {}),
    ...(schedule?.kind === "sandbox-stream" && streamSandbox
      ? { schedule: { ...schedule, kind: "stream" }, streamSandbox }
      : {}),
    ...(guestKind && jobJson.guestLimit !== undefined
      ? { payload: { ...payload, kind: guestKind } }
      : {}),
    ...(payload?.kind === "accessAgentTurn" && jobJson.cyberAccessProgram !== undefined
      ? { payload: { ...payload, kind: "agentTurn" } }
      : {}),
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

export function decodeRuntimeCronJobConfig(
  jobJson: Record<string, unknown>,
  retire: typeof retireSavedCronLogin = retireSavedCronLogin,
): {
  config: Record<string, unknown>;
  disabledError?: string;
} {
  const { config: retired, disabledError } = retire(jobJson);
  const config = decodeStoredCronJobConfig(retired);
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
  return { config, ...(disabledError ? { disabledError } : {}) };
}
