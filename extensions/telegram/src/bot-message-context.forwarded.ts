import { timestampMsToIsoString } from "openclaw/plugin-sdk/number-runtime";
export function formatTelegramForwardedMessageBody(params: {
  body: string;
  forwardedFrom?: string;
  forwardedDate?: number;
}): string {
  const forwardedAt = timestampMsToIsoString(params.forwardedDate);
  const forwardPrefix = params.forwardedFrom
    ? `[Forwarded from ${params.forwardedFrom}${forwardedAt ? ` at ${forwardedAt}` : ""}]`
    : undefined;
  return [forwardPrefix, params.body].filter(Boolean).join("\n");
}
