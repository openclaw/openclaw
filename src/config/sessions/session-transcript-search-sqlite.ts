import type { DatabaseSync } from "node:sqlite";

export function registerSessionTranscriptSearchSqlite(database: DatabaseSync): void {
  let previous: { source: string; matchers: RegExp[] } | undefined;
  database.function(
    "openclaw_transcript_match",
    { deterministic: true, directOnly: true },
    (text, source) => {
      if (typeof text !== "string" || typeof source !== "string") {
        return 0;
      }
      if (previous?.source !== source) {
        const patterns: unknown = JSON.parse(source);
        if (
          !Array.isArray(patterns) ||
          !patterns.every((value): value is string => typeof value === "string")
        ) {
          return 0;
        }
        previous = { source, matchers: patterns.map((pattern) => new RegExp(pattern, "u")) };
      }
      for (const matcher of previous.matchers) {
        if (!matcher.test(text)) {
          return 0;
        }
      }
      return 1;
    },
  );
}
