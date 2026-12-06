import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

export type SubagentStall = { sessionKey: string; summary: string };

/** Display facts for a stall wake. Earlier wakes have no per-child display receipt. */
export function readSubagentStall(message: unknown) {
  const row = asOptionalRecord(message);
  const source = asOptionalRecord(row?.provenance);
  if (
    row?.role !== "user" ||
    source?.kind !== "inter_session" ||
    source.sourceTool !== "subagent_stall"
  ) {
    return undefined;
  }
  const stored = asOptionalRecord(row.__openclaw)?.subagentStalls;
  const children: SubagentStall[] = Array.isArray(stored)
    ? stored.flatMap((item) => {
        const child = asOptionalRecord(item);
        return typeof child?.sessionKey === "string" &&
          child.sessionKey &&
          typeof child.summary === "string" &&
          child.summary
          ? [{ sessionKey: child.sessionKey, summary: child.summary }]
          : [];
      })
    : [];
  return {
    children,
    summary:
      children.map((child) => child.summary).join(" ") ||
      "Delegated work is taking longer than usual.",
  };
}
