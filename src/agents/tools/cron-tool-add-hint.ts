import { isRecord } from "../../utils.js";

const AT_SCHEDULE = '{"kind":"at","at":"YYYY-MM-DDTHH:mm","tz":"Area/City"}';

export function cronAddHint(job?: unknown): string {
  const hasPayload =
    isRecord(job) &&
    ((isRecord(job.payload) && Object.keys(job.payload).length > 0) ||
      job.text !== undefined ||
      job.message !== undefined);
  const hasTarget = isRecord(job) && job.sessionTarget !== undefined;
  const binding = "Keep the original position or both planId and slotId when retrying.";
  const timing =
    'Fill in the requested local time and time zone. For cron use {"kind":"cron","expr":"<expression>","tz":"Area/City"}.';
  if (!hasPayload && !hasTarget) {
    return `For a one-time reminder where main-session system events are allowed, use {"action":"add","job":{"name":"<planned name>","schedule":${AT_SCHEDULE},"payload":{"kind":"systemEvent","text":"<reminder>"}}}. ${timing} ${binding}`;
  }
  const payload = hasPayload
    ? "Keep the original payload (including agentTurn) or reminder text and the session target."
    : 'Keep the session target and supply a compatible payload. For an isolated session use {"kind":"agentTurn","message":"<reminder>"}.';
  return `For flat fields replace the top-level schedule and omit job. For a nested job replace job.schedule. ${payload} For a one-time reminder use ${AT_SCHEDULE}. ${timing} ${binding}`;
}
