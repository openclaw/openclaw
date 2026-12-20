import path from "node:path";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { timestampMsToIsoString } from "@openclaw/normalization-core/number-coercion";
import { hasNonEmptyString as isNonEmptyString } from "@openclaw/normalization-core/string-coerce";
import { resolveCronTriggerMinIntervalMs } from "../../config/cron-limits.js";
import { resolveReportedTimeZone } from "../../infra/format-time/format-datetime.js";
import { parseOffsetlessIsoDateTimeInTimeZone } from "../../infra/format-time/parse-offsetless-zoned-datetime.js";
import { isOffsetlessIsoDateTime } from "../../shared/iso-time.js";
import { isRecord } from "../../utils.js";
import { isStringOption } from "../../utils/string-readers.js";

const CRON_SCHEDULE_KINDS = ["at", "every", "cron", "on-exit", "stream", "event"] as const;
const CRON_PAYLOAD_KINDS = ["systemEvent", "agentTurn", "script", "command"] as const;
const CRON_FLAT_PAYLOAD_KEYS = [
  "message",
  "text",
  "script",
  "model",
  "fallbacks",
  "toolsAllow",
  "thinking",
  "timeoutSeconds",
  "toolBudget",
  "lightContext",
  "includeReasoning",
  "skipIfScratchEmpty",
  "allowUnsafeExternalContent",
] as const;
const CRON_FLAT_SCHEDULE_KEYS = [
  "kind",
  "at",
  "atMs",
  "every",
  "everyMs",
  "anchorMs",
  "cron",
  "expr",
  "tz",
  "stagger",
  "staggerMs",
  "exact",
  "command",
  "cwd",
  "mode",
  "match",
  "batchMs",
  "maxBatchBytes",
  "source",
  "options",
] as const;
const CRON_RECOVERABLE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "name",
  "declarationKey",
  "displayName",
  "owner",
  "schedule",
  "pacing",
  "activeHours",
  "idleOnly",
  "cyberAccessProgram",
  "trigger",
  "sessionTarget",
  "wakeMode",
  "payload",
  "delivery",
  "enabled",
  "description",
  "deleteAfterRun",
  "agentId",
  "sessionKey",
  "failureAlert",
  "namePayload",
  "scheduleKind",
  "sessionTargetName",
  ...CRON_FLAT_PAYLOAD_KEYS,
  ...CRON_FLAT_SCHEDULE_KEYS,
]);

const CRON_NESTABLE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "activeHours",
  "delivery",
  "failureAlert",
  "owner",
  "pacing",
  "idleOnly",
  "cyberAccessProgram",
  "payload",
  "schedule",
  "trigger",
]);

const CRON_UNSAFE_KEY_SEGMENTS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function isCronScheduleKind(value: unknown): value is (typeof CRON_SCHEDULE_KINDS)[number] {
  return isStringOption(value, CRON_SCHEDULE_KINDS);
}

function isCronPayloadKind(value: unknown): value is (typeof CRON_PAYLOAD_KINDS)[number] {
  return isStringOption(value, CRON_PAYLOAD_KINDS);
}

function isStringArrayOrNull(value: unknown): boolean {
  return (
    value === null || (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
  );
}

function moveDefinedField(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  from: string,
  to = from,
): boolean {
  if (source[from] === undefined) {
    return false;
  }
  target[to] = source[from];
  delete source[from];
  return true;
}

function repairConcatenatedCronToolKeys(value: Record<string, unknown>): void {
  if (!isRecord(value.payload) && isRecord(value.namePayload)) {
    value.payload = { ...value.namePayload };
  }
  const rawScheduleKind = value.scheduleKind;
  if (!isRecord(value.schedule)) {
    if (isRecord(rawScheduleKind)) {
      value.schedule = { ...rawScheduleKind };
    } else if (isCronScheduleKind(rawScheduleKind)) {
      value.schedule = { kind: rawScheduleKind };
    }
  } else if (isCronScheduleKind(rawScheduleKind) && !isCronScheduleKind(value.schedule.kind)) {
    value.schedule = { ...value.schedule, kind: rawScheduleKind };
  }
  if (!isNonEmptyString(value.name) && isNonEmptyString(value.sessionTargetName)) {
    value.name = value.sessionTargetName;
  }
  delete value.namePayload;
  delete value.scheduleKind;
  delete value.sessionTargetName;
}

function setScheduleAtMs(schedule: Record<string, unknown>, value: unknown): void {
  const atMs = typeof value === "number" ? value : Number(value);
  schedule.at = Number.isFinite(atMs) ? (timestampMsToIsoString(Math.floor(atMs)) ?? value) : value;
  if (!isCronScheduleKind(schedule.kind)) {
    schedule.kind = "at";
  }
}

function canonicalizeCronToolSchedule(value: Record<string, unknown>): void {
  const schedule = isRecord(value.schedule) ? { ...value.schedule } : {};

  if (
    (schedule.command !== undefined || value.command !== undefined) &&
    !isCronScheduleKind(schedule.kind) &&
    !isCronScheduleKind(value.kind)
  ) {
    throw new Error(
      'A command schedule needs an explicit schedule.kind. Read the full automations schema and WATCH OUTPUT example before retrying. For a stream, use kind:"stream" and command as an argv array.',
    );
  }

  if (schedule.atMs !== undefined) {
    setScheduleAtMs(schedule, schedule.atMs);
    delete schedule.atMs;
  }
  for (const [from, to] of [
    ["every", "everyMs"],
    ["cron", "expr"],
    ["stagger", "staggerMs"],
  ] as const) {
    if (schedule[to] === undefined) {
      moveDefinedField(schedule, schedule, from, to);
    }
  }
  if (schedule.exact === true && schedule.staggerMs === undefined) {
    schedule.staggerMs = 0;
  }
  delete schedule.exact;

  if (isCronScheduleKind(value.kind) && !isCronScheduleKind(schedule.kind)) {
    schedule.kind = value.kind;
    delete value.kind;
  }

  const movedAt = moveDefinedField(value, schedule, "at");
  if (movedAt && !isCronScheduleKind(schedule.kind)) {
    schedule.kind = "at";
  }

  if (value.atMs !== undefined) {
    setScheduleAtMs(schedule, value.atMs);
    delete value.atMs;
  }

  for (const [kind, target, sources] of [
    ["every", "everyMs", ["everyMs", "every"]],
    ["cron", "expr", ["cron", "expr"]],
  ] as const) {
    const moved = sources.some((source) => moveDefinedField(value, schedule, source, target));
    if (moved && !isCronScheduleKind(schedule.kind)) {
      schedule.kind = kind;
    }
  }

  moveDefinedField(value, schedule, "command");

  for (const key of [
    "anchorMs",
    "tz",
    "staggerMs",
    "cwd",
    "mode",
    "match",
    "batchMs",
    "maxBatchBytes",
    "source",
    "options",
  ] as const) {
    moveDefinedField(value, schedule, key);
  }
  moveDefinedField(value, schedule, "stagger", "staggerMs");

  if (value.exact === true && schedule.staggerMs === undefined) {
    schedule.staggerMs = 0;
  }
  delete value.exact;

  if (!isCronScheduleKind(schedule.kind)) {
    if (schedule.at !== undefined) {
      schedule.kind = "at";
    } else if (schedule.everyMs !== undefined) {
      schedule.kind = "every";
    } else if (schedule.expr !== undefined) {
      schedule.kind = "cron";
    }
  }

  if (schedule.kind === "at" && schedule.tz !== undefined && typeof schedule.at === "string") {
    const at = schedule.at.trim();
    if (isOffsetlessIsoDateTime(at)) {
      const zone = resolveReportedTimeZone(schedule.tz);
      if (!zone) {
        throw new Error("For a local reminder, supply a named time zone such as America/New_York.");
      }
      const parsed = parseOffsetlessIsoDateTimeInTimeZone(at, zone, "reject");
      if (!parsed.ok) {
        throw new Error(
          parsed.reason === "ambiguous-datetime"
            ? "That local time occurs twice. Ask which occurrence to use, then supply its explicit offset."
            : "That local date and time does not exist in this time zone. Ask for another time.",
        );
      }
      schedule.at = parsed.iso;
      delete schedule.tz;
    }
  }

  if (isRecord(value.schedule) || Object.keys(schedule).length > 0) {
    value.schedule = schedule;
  }
}

function canonicalizeCronToolPayload(value: Record<string, unknown>): void {
  const payload = isRecord(value.payload) ? { ...value.payload } : {};

  for (const key of CRON_FLAT_PAYLOAD_KEYS) {
    moveDefinedField(value, payload, key);
  }

  if (isCronPayloadKind(value.kind) && !isCronPayloadKind(payload.kind)) {
    payload.kind = value.kind;
    delete value.kind;
  }

  if (!isCronPayloadKind(payload.kind)) {
    if (isNonEmptyString(payload.script)) {
      payload.kind = "script";
    } else {
      const hasAgentTurnSignal =
        isNonEmptyString(payload.message) ||
        isNonEmptyString(payload.model) ||
        payload.model === null ||
        isNonEmptyString(payload.thinking) ||
        (typeof payload.timeoutSeconds === "number" && isNonEmptyString(payload.text)) ||
        typeof payload.lightContext === "boolean" ||
        typeof payload.includeReasoning === "boolean" ||
        typeof payload.skipIfScratchEmpty === "boolean" ||
        typeof payload.allowUnsafeExternalContent === "boolean" ||
        (payload.fallbacks !== undefined && isStringArrayOrNull(payload.fallbacks));
      if (hasAgentTurnSignal) {
        payload.kind = "agentTurn";
      } else if (isNonEmptyString(payload.text)) {
        payload.kind = "systemEvent";
      }
    }
  }

  if (isRecord(value.payload) || Object.keys(payload).length > 0) {
    value.payload = payload;
  }
}

function repairPaddedCronKeys(value: Record<string, unknown>): void {
  for (const key of Object.keys(value)) {
    const trimmed = key.trim();
    if (trimmed !== key && CRON_RECOVERABLE_OBJECT_KEYS.has(trimmed) && !(trimmed in value)) {
      value[trimmed] = value[key];
      delete value[key];
    }
  }
}

function stripCronKeyQuotes(segment: string): string {
  if (segment.length >= 2) {
    const first = segment[0];
    if ((first === '"' || first === "'") && segment.endsWith(first)) {
      return segment.slice(1, -1);
    }
  }
  return segment;
}

function nestDottedCronKey(
  value: Record<string, unknown>,
  key: string,
  entry: unknown,
  canonicalRoots: ReadonlySet<string>,
): "recovered" | "conflict" | "ignored" {
  const segments = stripCronKeyQuotes(key.trim())
    .split(".")
    .map((segment) => segment.trim());
  if (segments[0] === "job") {
    segments.shift();
  }
  const [root, ...rest] = segments;
  if (rest.length === 0 || !root || !CRON_NESTABLE_OBJECT_KEYS.has(root)) {
    return "ignored";
  }
  if (segments.some((segment) => !segment || CRON_UNSAFE_KEY_SEGMENTS.has(segment))) {
    return "ignored";
  }
  let cursor = value;
  for (const [index, segment] of segments.entries()) {
    const last = index === segments.length - 1;
    if (segment in cursor) {
      if (last) {
        return "conflict";
      }
      const child = cursor[segment];
      if (!isRecord(child)) {
        return "conflict";
      }
      if (canonicalRoots.has(root)) {
        return "recovered";
      }
      cursor = child;
      continue;
    }
    if (last) {
      cursor[segment] = entry;
      return "recovered";
    }
    const child: Record<string, unknown> = {};
    cursor[segment] = child;
    cursor = child;
  }
  return "recovered";
}

function fileCondition(trigger: Record<string, unknown>) {
  const file = trigger.path;
  if (
    !isNonEmptyString(file) ||
    Object.keys(trigger).some((key) => !["path", "exists", "contains", "once"].includes(key)) ||
    "exists" in trigger === "contains" in trigger
  ) {
    throw new Error("Specify a file path and either exists or contains.");
  }
  const once = trigger.once === undefined ? {} : { once: trigger.once };
  if (isNonEmptyString(trigger.contains)) {
    return {
      ...once,
      script: `const r = await read({path:${JSON.stringify(file)}}); if (r.kind !== "text" || r.truncation) throw Error("Need the complete text file"); return {fire:r.content.includes(${JSON.stringify(trigger.contains)})};`,
    };
  }
  if (typeof trigger.exists !== "boolean") {
    throw new Error("Use a boolean for exists or nonempty text for contains.");
  }
  const parent = JSON.stringify(path.dirname(file));
  const name = JSON.stringify(path.basename(file));
  return {
    ...once,
    script: `const r = await ls({path:${parent}}); if (r.nextAfter) throw Error("Incomplete listing"); return {fire:r.content.split("\\n").includes(JSON.stringify(${name})) === ${trigger.exists}};`,
  };
}

function canonicalizeCronToolObject(value: Record<string, unknown>): Record<string, unknown> {
  const unwrapped = isRecord(value.data) ? value.data : isRecord(value.job) ? value.job : value;
  const next = { ...unwrapped };
  repairPaddedCronKeys(next);
  repairConcatenatedCronToolKeys(next);
  canonicalizeCronToolSchedule(next);
  canonicalizeCronToolPayload(next);
  return next;
}

const CRON_CREATE_NULLABLE_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(["agentId", "sessionKey"]);

function deleteNullFields(record: Record<string, unknown>, keep?: ReadonlySet<string>): void {
  for (const [key, entry] of Object.entries(record)) {
    if (entry === null && !keep?.has(key)) {
      delete record[key];
    } else if (isRecord(entry)) {
      deleteNullFields(entry);
    }
  }
}

export function stripCronCreateNullClears(value: Record<string, unknown>): Record<string, unknown> {
  deleteNullFields(value, CRON_CREATE_NULLABLE_TOP_LEVEL_KEYS);
  return value;
}

export function isEmptyRecoveredCronPatch(value: unknown): boolean {
  if (!isRecord(value)) {
    return true;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 0 ||
    (keys.length === 1 &&
      keys[0] === "payload" &&
      isRecord(value.payload) &&
      Object.keys(value.payload).length === 0)
  );
}

function recoverCronObjectFromFlatParams(params: Record<string, unknown>): {
  found: boolean;
  value: Record<string, unknown>;
} {
  const value: Record<string, unknown> = {};
  for (const key of Object.keys(params)) {
    if (CRON_RECOVERABLE_OBJECT_KEYS.has(key) && params[key] !== undefined) {
      value[key] = params[key];
    }
  }
  const canonicalRoots = new Set(Object.keys(value));
  for (const key of Object.keys(params)) {
    if (CRON_RECOVERABLE_OBJECT_KEYS.has(key) || params[key] === undefined) {
      continue;
    }
    const outcome = nestDottedCronKey(value, key, params[key], canonicalRoots);
    if (outcome === "conflict") {
      value[key] = params[key];
    }
  }
  return { found: Object.keys(value).length > 0, value: canonicalizeCronToolObject(value) };
}

function hasCronCreateSignal(value: Record<string, unknown>): boolean {
  return (
    value.schedule !== undefined ||
    value.at !== undefined ||
    value.atMs !== undefined ||
    value.everyMs !== undefined ||
    value.cron !== undefined ||
    value.expr !== undefined ||
    value.payload !== undefined ||
    value.message !== undefined ||
    value.text !== undefined
  );
}

export function prepareCronToolArguments(args: unknown): unknown {
  if (
    !isRecord(args) ||
    (args.action !== "add" && args.action !== "update") ||
    args.job === undefined ||
    isRecord(args.job)
  ) {
    return args;
  }
  const parsedJob = typeof args.job === "string" ? safeParseJsonRecord(args.job) : undefined;
  if (parsedJob) {
    return { ...args, job: parsedJob };
  }
  const prepared = { ...args };
  readCronToolJob(prepared, args.action);
  prepared.job = undefined;
  return prepared;
}

export function readCronToolJob(params: Record<string, unknown>, action: "add" | "update") {
  let recovered = false;
  if (!isRecord(params.job) || Object.keys(params.job).length === 0) {
    const synthetic = recoverCronObjectFromFlatParams(params);
    if (synthetic.found && (action === "update" || hasCronCreateSignal(synthetic.value))) {
      params.job = synthetic.value;
      recovered = true;
    }
  }
  if (!isRecord(params.job)) {
    throw new Error("job required: provide an object or usable flat job fields");
  }
  const job = canonicalizeCronToolObject(params.job);
  if (isRecord(job.trigger) && "path" in job.trigger) {
    job.trigger = fileCondition(job.trigger);
    if (action === "add" && job.deleteAfterRun === true && job.schedule === undefined) {
      job.schedule = { kind: "every", everyMs: resolveCronTriggerMinIntervalMs() };
    }
  }
  return { job, recovered };
}
