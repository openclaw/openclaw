import type { AgentToolResult } from "openclaw/plugin-sdk/agent-core";
import { asNullableRecord, readStringValue } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";

export type BrowserTabIdentity = { targetId: string; profile: string } & (
  | { target: "host" }
  | { target: "node"; node: string }
);

export function withBrowserTabDetails(
  result: AgentToolResult<unknown>,
  identity: BrowserTabIdentity | undefined,
): AgentToolResult<unknown> {
  // UI addressing only; normal tool content and authorization stay unchanged.
  const details = asNullableRecord(result.details);
  if (
    !identity ||
    !details ||
    details.ok === false ||
    details.isError === true ||
    (Array.isArray(details.results) &&
      details.results.some((entry) => asNullableRecord(entry)?.ok === false)) ||
    asNullableRecord(details.aborted)?.reason === "closed"
  ) {
    return result;
  }
  const url = readStringValue(details.url);
  const protocol = url ? URL.parse(url)?.protocol : undefined;
  const title = readStringValue(details.title);
  return {
    ...result,
    details: {
      ...details,
      browserTab: {
        ...identity,
        ...(url && (protocol === "http:" || protocol === "https:")
          ? { url: truncateUtf16Safe(url, 2048) }
          : {}),
        ...(title ? { title: truncateUtf16Safe(title, 512) } : {}),
      },
    },
  };
}
