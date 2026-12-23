export const CLAUDE_FIVE_HOUR_LIMIT_CODE = "claude_five_hour_limit";

export const CLAUDE_LIMIT_RESET_RE =
  /\byou['’]ve hit your (?:(?:(?<kind>[\w-]+) )?limit ·|individual usage limit · (?:ask your admin for a higher limit · )?your (?<plan>session|weekly|5-hour|opus|sonnet|fable) limit) resets (?:(?<weekday>sun|mon|tue|wed|thu|fri|sat) |(?<month>jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?) (?<day>\d{1,2})(?:st|nd|rd|th)?,? (?:at )?)?(?<hour>1[0-2]|0?[1-9])(?::(?<minute>[0-5]\d))? ?(?<period>am|pm)(?: \((?<zone>[^()\r\n]*)(?<zoneEnd>\)|$))?(?=[.,;!\r\n]|$)/i;

export function readStandaloneClaudeLimitReset(message: string) {
  const text = message.trim().replace(/[.!]$/, "");
  const match = text.match(CLAUDE_LIMIT_RESET_RE);
  return match?.[0] === text ? match.groups : undefined;
}
