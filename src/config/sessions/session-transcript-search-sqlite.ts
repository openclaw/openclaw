import type { DatabaseSync } from "node:sqlite";

export function registerSessionTranscriptSearchSqlite(database: DatabaseSync): void {
  let previous: { pattern: string; matcher: RegExp } | undefined;
  database.function(
    "openclaw_transcript_match",
    { deterministic: true, directOnly: true },
    (text, pattern) => {
      if (typeof text !== "string" || typeof pattern !== "string") {
        return 0;
      }
      if (previous?.pattern !== pattern) {
        previous = { pattern, matcher: new RegExp(pattern, "u") };
      }
      return Number(previous.matcher.test(text));
    },
  );
}
