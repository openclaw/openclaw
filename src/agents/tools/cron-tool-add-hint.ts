import { isRecord } from "../../utils.js";

const AT_SCHEDULE = '{"kind":"at","at":"YYYY-MM-DDTHH:mm","tz":"Area/City"}';

export function cronAddHint(job?: unknown): string {
  const example =
    isRecord(job) && (job.payload !== undefined || job.sessionTarget !== undefined)
      ? `Replace only job.schedule and keep the original payload (including agentTurn) and session target. For a one-time reminder use ${AT_SCHEDULE}.`
      : `For a one-time reminder where main-session system events are allowed, use {"action":"add","job":{"name":"<planned name>","schedule":${AT_SCHEDULE},"payload":{"kind":"systemEvent","text":"<reminder>"}}}.`;
  return (
    example +
    ' Fill in the requested local time and time zone. For cron use {"kind":"cron","expr":"<expression>","tz":"Area/City"}. Keep the original position or both planId and slotId when retrying.'
  );
}
