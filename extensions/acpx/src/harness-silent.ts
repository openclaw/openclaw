import { SILENT_REPLY_TOKEN, isSilentReplyText } from "openclaw/plugin-sdk/reply-runtime";
// Gemini-based ACP agents sometimes close their silent reply with Liquid tags
// ("NO_REPLY{% endraw %}"). Read that line as the plain token; core rules do the rest.
const LIQUID_ENDRAW = "{% ENDRAW %}";
const TAGGED_SILENT_LINE = /^(\s*NO_REPLY)[ \t]*\{% endraw %\}(?=[ \t]*(?:\n|$))/iu;
const plainSilentLine = (text: string) => text.replace(TAGGED_SILENT_LINE, "$1");
export function mayBecomeAcpSilentText(text: string): boolean {
  const candidate = plainSilentLine(text).trimStart().toUpperCase();
  if (candidate.length <= SILENT_REPLY_TOKEN.length) {
    return SILENT_REPLY_TOKEN.startsWith(candidate);
  }
  const tail = candidate.slice(SILENT_REPLY_TOKEN.length).replace(/^[ \t]+/u, "");
  return (
    candidate.startsWith(SILENT_REPLY_TOKEN) && (!tail.trim() || LIQUID_ENDRAW.startsWith(tail))
  );
}

export function isAcpSilentText(text: string) {
  return isSilentReplyText(plainSilentLine(text));
}
