import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "../../utils.js";

const AT_SCHEDULE = '{"kind":"at","at":"YYYY-MM-DDTHH:mm","tz":"Area/City"}';

const BINDING = "Keep the original position or both planId and slotId when retrying.";

export function parseCronJobWrapper(job: unknown) {
  return typeof job === "string" ? safeParseJsonRecord(job) : undefined;
}

export function cronAddWrapperHint(args: Record<string, unknown>): string {
  const parsed = parseCronJobWrapper(args.job);
  if (parsed && Object.keys(parsed).length > 0) {
    return `Pass the entire parsed object as job instead of a JSON string. Keep its payload, session target and delivery settings. ${BINDING}`;
  }
  if (args.schedule !== undefined && !isRecord(args.schedule)) {
    return cronAddHint(args);
  }
  return `Omit the invalid job wrapper and keep all usable flat fields together. ${BINDING}`;
}

export function cronAddHint(job?: unknown, nestedKey?: "data" | "job"): string {
  const hasPayload =
    isRecord(job) &&
    ((isRecord(job.payload) && Object.keys(job.payload).length > 0) ||
      job.text !== undefined ||
      job.message !== undefined);
  const hasTarget = isRecord(job) && job.sessionTarget !== undefined;
  const timing =
    'Fill in the requested local time and time zone. For cron use {"kind":"cron","expr":"<expression>","tz":"Area/City"}.';
  const unwrap = nestedKey
    ? `Move the entire job.${nestedKey} object into job before replacing job.schedule. `
    : "";
  if (!hasPayload && !hasTarget) {
    return `${unwrap}For a one-time reminder where main-session system events are allowed, use {"action":"add","job":{"name":"<planned name>","schedule":${AT_SCHEDULE},"payload":{"kind":"systemEvent","text":"<reminder>"}}}. ${timing} ${BINDING}`;
  }
  const payload = hasPayload
    ? "Keep the original payload (including agentTurn) or reminder text and the session target."
    : 'Keep the session target and supply a compatible payload. For an isolated session use {"kind":"agentTurn","message":"<reminder>"}.';
  const repair =
    unwrap ||
    "For flat fields replace the top-level schedule and omit job. For a nested job replace job.schedule. ";
  return `${repair}${payload} For a one-time reminder use ${AT_SCHEDULE}. ${timing} ${BINDING}`;
}
