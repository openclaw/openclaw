import {
  asSafeIntegerInRange,
  MAX_DATE_TIMESTAMP_MS,
} from "@openclaw/normalization-core/number-coercion";
import { asRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { compileSafeRegex } from "../security/safe-regex.js";
import { assertCronActiveHours } from "./active-hours.js";
import { parseAbsoluteTimeMs } from "./parse.js";
import {
  isAutomationLastMeaningfulResult,
  isCronCyberAccessProgram,
} from "./persisted-validators.generated.js";
import { decodePluginCommandSchedule } from "./plugin-command-schedule.js";
import { PLUGIN_COMMAND_SCHEDULE_MESSAGE } from "./plugin-command-schedule.types.js";
import { isCronEventSchedule } from "./source-schedule.js";
import { decodeCronStreamOperatorSource } from "./stream-operator-source.js";
import { parseCronStreamSandboxTarget } from "./stream-sandbox-target.js";
import type { CronJobState } from "./types.js";

export function validScribeReaderGrant(declarationKey: unknown, payload: Record<string, unknown>) {
  if (payload.scribeReaders === undefined) {
    return payload.kind !== "readerAgentTurn";
  }
  return (
    typeof declarationKey === "string" &&
    declarationKey.startsWith("knowledge:scribe:knowledge:") &&
    (payload.kind === "agentTurn" || payload.kind === "readerAgentTurn") &&
    isRecord(payload.scribeReaders) &&
    payload.toolsAllowExact === true &&
    Array.isArray(payload.toolsAllow) &&
    payload.toolsAllow.every(
      (name) =>
        typeof name === "string" &&
        (name === "skills_read" || name.startsWith("knowledge_") || name.includes("__")),
    )
  );
}

const CRON_STATE_TIMESTAMP_FIELDS = [
  "nextRunAtMs",
  "scheduleActivatedAtMs",
  "startupCatchupAtMs",
  "pacedNextRunAtMs",
  "forcePreservedNextRunAtMs",
  "queuedAtMs",
  "runningAtMs",
  "lastRunAtMs",
  "lastFailureAlertAtMs",
  "lastTriggerEvalAtMs",
  "lastTriggerFireAtMs",
  "streamLastStartedAtMs",
  "streamLastExitAtMs",
] as const satisfies readonly (keyof CronJobState)[];

function isValidStateTimestamp(value: unknown): boolean {
  return asSafeIntegerInRange(value, { min: 0, max: MAX_DATE_TIMESTAMP_MS }) !== undefined;
}

function getInvalidCronJobStateTimestampField(state: unknown): string | undefined {
  const record = asRecord(state);
  const field = CRON_STATE_TIMESTAMP_FIELDS.find(
    (key) => record[key] !== undefined && !isValidStateTimestamp(record[key]),
  );
  if (field) {
    return field;
  }
  const atMs = asRecord(record.autoDisabled).atMs;
  return atMs !== undefined && !isValidStateTimestamp(atMs) ? "autoDisabled.atMs" : undefined;
}

export function assertCronJobStateTimestamps(state: Partial<CronJobState>): void {
  if (Object.hasOwn(state, "pluginCommandRuns")) {
    throw new Error(
      "cron state.pluginCommandRuns is private launch accounting and cannot be authored",
    );
  }
  if (Object.hasOwn(state, "pluginCommandBinding")) {
    throw new Error(
      "cron state.pluginCommandBinding is private restart continuity and cannot be authored",
    );
  }
  const invalidField = getInvalidCronJobStateTimestampField(state);
  if (invalidField) {
    throw new Error(
      `cron state.${invalidField} must be a non-negative Date-valid integer timestamp`,
    );
  }
}

type InvalidPersistedCronJobReason =
  | "missing-id"
  | "missing-schedule"
  | "invalid-schedule"
  | "invalid-state"
  | "invalid-plugin-command"
  | "invalid-execution-policy"
  | "unsatisfiable-schedule"
  | "invalid-trigger"
  | "missing-payload"
  | "invalid-payload";

export function getInvalidPersistedCronJobReason(
  candidate: Record<string, unknown>,
): InvalidPersistedCronJobReason | null {
  const id = candidate.id;
  if (typeof id !== "string" || !id.trim()) {
    return "missing-id";
  }
  const lastMeaningfulResult = asRecord(candidate.state).lastMeaningfulResult;
  if (
    lastMeaningfulResult !== undefined &&
    !isAutomationLastMeaningfulResult(lastMeaningfulResult)
  ) {
    return "invalid-state";
  }
  if (getInvalidCronJobStateTimestampField(candidate.state)) {
    return "invalid-state";
  }
  if (candidate.pluginCommand !== undefined) {
    try {
      decodePluginCommandSchedule(candidate.pluginCommand);
    } catch {
      return "invalid-plugin-command";
    }
  }
  const storedKind = asRecord(candidate.payload).kind;
  const agentTurn =
    storedKind === "agentTurn" ||
    storedKind === "accessAgentTurn" ||
    storedKind === "readerAgentTurn" ||
    storedKind === "exactAgentTurn";
  if (
    candidate.cyberAccessProgram !== undefined &&
    (!isCronCyberAccessProgram(candidate.cyberAccessProgram) || !agentTurn)
  ) {
    return "invalid-execution-policy";
  }
  if (candidate.idleOnly !== undefined && typeof candidate.idleOnly !== "boolean") {
    return "invalid-execution-policy";
  }
  if (candidate.activeHours !== undefined) {
    const { start, end, timezone } = asRecord(candidate.activeHours);
    if (
      typeof start !== "string" ||
      typeof end !== "string" ||
      (timezone !== undefined && typeof timezone !== "string")
    ) {
      return "invalid-execution-policy";
    }
    try {
      assertCronActiveHours({ start, end, timezone });
    } catch {
      return "invalid-execution-policy";
    }
  }
  const schedule = candidate.schedule;
  if (!schedule || Array.isArray(schedule)) {
    return "missing-schedule";
  }
  const legacySchedule = typeof schedule === "string";
  if (!legacySchedule && typeof schedule !== "object") {
    return "missing-schedule";
  }
  const scheduleRecord = asRecord(schedule);
  const scheduleKind = scheduleRecord.kind;
  if (
    !legacySchedule &&
    scheduleKind !== "at" &&
    scheduleKind !== "every" &&
    scheduleKind !== "cron" &&
    scheduleKind !== "on-exit" &&
    scheduleKind !== "stream" &&
    scheduleKind !== "event" &&
    scheduleKind !== "sandbox-stream"
  ) {
    return "invalid-schedule";
  }
  if (
    (scheduleKind === "sandbox-stream" || candidate.streamSandbox !== undefined) &&
    ((scheduleKind !== "stream" && scheduleKind !== "sandbox-stream") ||
      !parseCronStreamSandboxTarget(candidate.streamSandbox))
  ) {
    return "invalid-schedule";
  }
  if (candidate.streamOperatorSource !== undefined) {
    if (scheduleKind !== "stream" || candidate.streamSandbox !== undefined) {
      return "invalid-execution-policy";
    }
    try {
      decodeCronStreamOperatorSource(candidate.streamOperatorSource);
    } catch {
      return "invalid-execution-policy";
    }
  }
  if (scheduleKind === "event" && !isCronEventSchedule(schedule)) {
    return "invalid-schedule";
  }
  if (scheduleKind === "at") {
    const at = scheduleRecord.at;
    if (typeof at !== "string" || parseAbsoluteTimeMs(at) === null) {
      return "invalid-schedule";
    }
  }
  if (scheduleKind === "every") {
    const everyMs = scheduleRecord.everyMs;
    const anchorMs = scheduleRecord.anchorMs;
    if (
      asSafeIntegerInRange(everyMs, { min: 1, max: MAX_DATE_TIMESTAMP_MS }) === undefined ||
      (anchorMs !== undefined &&
        asSafeIntegerInRange(anchorMs, { min: 0, max: MAX_DATE_TIMESTAMP_MS }) === undefined)
    ) {
      return "invalid-schedule";
    }
  }
  if (scheduleKind === "cron") {
    const expr = scheduleRecord.expr;
    const staggerMs = scheduleRecord.staggerMs;
    if (
      typeof expr !== "string" ||
      expr.trim().length === 0 ||
      (staggerMs !== undefined &&
        asSafeIntegerInRange(staggerMs, { min: 0, max: MAX_DATE_TIMESTAMP_MS }) === undefined)
    ) {
      return "invalid-schedule";
    }
  }
  if (scheduleKind === "on-exit") {
    const command = scheduleRecord.command;
    if (typeof command !== "string" || command.trim().length === 0) {
      return "invalid-schedule";
    }
  }
  if (scheduleKind === "stream" || scheduleKind === "sandbox-stream") {
    const command = scheduleRecord.command;
    const mode = scheduleRecord.mode ?? "line";
    const batchFieldValid = (value: unknown) =>
      value === undefined || asSafeIntegerInRange(value, {}) !== undefined;
    if (
      !Array.isArray(command) ||
      command.length === 0 ||
      command.some((value) => typeof value !== "string" || value.length === 0) ||
      (mode !== "line" && mode !== "match") ||
      (mode === "match" && typeof scheduleRecord.match !== "string") ||
      (mode === "line" && scheduleRecord.match !== undefined) ||
      !batchFieldValid(scheduleRecord.batchMs) ||
      !batchFieldValid(scheduleRecord.maxBatchBytes)
    ) {
      return "invalid-schedule";
    }
    if (mode === "match") {
      if (!compileSafeRegex(scheduleRecord.match as string)) {
        return "invalid-schedule";
      }
    }
  }
  if ("trigger" in candidate) {
    const trigger = candidate.trigger;
    if (!trigger || typeof trigger !== "object" || Array.isArray(trigger)) {
      return "invalid-trigger";
    }
    const script = (trigger as Record<string, unknown>).script;
    if (
      typeof script !== "string" ||
      script.trim().length === 0 ||
      scheduleKind === "at" ||
      scheduleKind === "on-exit" ||
      scheduleKind === "event"
    ) {
      return "invalid-trigger";
    }
  }
  const payload = candidate.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "missing-payload";
  }
  const payloadRecord = payload as Record<string, unknown>;
  if (payloadRecord.kind === "accessAgentTurn" && candidate.cyberAccessProgram === undefined) {
    return "invalid-execution-policy";
  }
  if (!validScribeReaderGrant(candidate.declarationKey, payloadRecord)) {
    return "invalid-payload";
  }
  if (storedKind === "exactAgentTurn" && payloadRecord.toolsAllowExact !== true) {
    return "invalid-payload";
  }
  const payloadKind = agentTurn
    ? "agentTurn"
    : payloadRecord.kind === "operatorScript"
      ? "script"
      : payloadRecord.kind;
  if (payloadKind === "pluginCommand" || candidate.pluginCommand !== undefined) {
    const stored =
      payloadKind === "pluginCommand" &&
      Object.keys(payloadRecord).every((key) => key === "kind" || key === "toolsAllow");
    const decoded =
      payloadKind === "agentTurn" && payloadRecord.message === PLUGIN_COMMAND_SCHEDULE_MESSAGE;
    return candidate.pluginCommand !== undefined &&
      (stored || decoded) &&
      Array.isArray(payloadRecord.toolsAllow) &&
      payloadRecord.toolsAllow.every((tool) => typeof tool === "string") &&
      scheduleKind !== "event"
      ? null
      : "invalid-payload";
  }
  if (
    payloadKind !== "systemEvent" &&
    payloadKind !== "agentTurn" &&
    payloadKind !== "command" &&
    payloadKind !== "script"
  ) {
    return "invalid-payload";
  }
  const requiredText =
    payloadKind === "systemEvent"
      ? payloadRecord.text
      : payloadKind === "agentTurn"
        ? payloadRecord.message
        : payloadKind === "script"
          ? payloadRecord.script
          : undefined;
  if (
    (payloadKind === "systemEvent" || payloadKind === "agentTurn" || payloadKind === "script") &&
    (typeof requiredText !== "string" || (payloadKind !== "systemEvent" && !requiredText.trim()))
  ) {
    return "invalid-payload";
  }
  if (scheduleKind === "event" && payloadKind !== "agentTurn") {
    return "invalid-payload";
  }
  if (
    payloadKind === "agentTurn" &&
    ["skipIfScratchEmpty", "includeReasoning"].some(
      (field) => payloadRecord[field] !== undefined && typeof payloadRecord[field] !== "boolean",
    )
  ) {
    return "invalid-payload";
  }
  if (payloadKind === "command") {
    const argv = payloadRecord.argv;
    if (
      !Array.isArray(argv) ||
      argv.length === 0 ||
      argv.some((value) => typeof value !== "string" || value.length === 0)
    ) {
      return "invalid-payload";
    }
    if (scheduleKind === "stream" || scheduleKind === "sandbox-stream") {
      return "invalid-payload";
    }
  }
  return null;
}
