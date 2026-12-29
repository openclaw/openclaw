import path from "node:path";
import { expect, it } from "vitest";
import { execNodeEvalSync } from "../../src/test-utils/node-process.js";
import { withTempDir } from "../../src/test-utils/temp-dir.js";

it.each([false, true])(
  "traces transcript ranges once on close or exhaustion (artifacts=%s)",
  async (artifacts) => {
    await withTempDir("turn-preload-", async (root) => {
      const preload = new URL("../../scripts/bench-transcript-turn-preload.mjs", import.meta.url);
      if (artifacts) {
        preload.searchParams.set("artifacts", "1");
      }
      const output = execNodeEvalSync(
        `import { readFileSync } from "node:fs";
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(":memory:");
      db.exec("CREATE TABLE session_transcript_active_events(message_position INTEGER, event_json TEXT)");
      db.exec("INSERT INTO session_transcript_active_events VALUES (0, 'a'), (1, 'long'), (2, 'z')");
      const range = ' from "session_transcript_active_events" as "active" join "session_transcript_active_events" as "event" using (message_position) where "active"."message_position" >= 0';
      const cursor = db.prepare('select length("event"."event_json") as "serialized_bytes"' + range);
      for (const row of cursor.iterate()) {
        break;
      }
      const events = db.prepare('select "event"."event_json"' + range).iterate();
      Array.from(events);
      events.return();
      const bounded = db.prepare(
        'select length("event"."event_json") as "serialized_bytes", ' +
        'case when "event"."message_position" = 0 then "event"."event_json" end as "event_json", ' +
        'case when "event"."message_position" = 2 then zeroblob(1) end as "event_zstd"' + range
      );
      Array.from(bounded.iterate());
      db.close();
      const trace = readFileSync(process.env.OPENCLAW_TURN_TRACE, "utf8").trim().split("\\n").map(JSON.parse);
      console.log(JSON.stringify({
        queries: trace.filter(event => event.sql?.startsWith("select ")).length,
        scans: trace.filter(event => typeof event.transcriptRows === "number").map(event => [event.metadataRows, event.transcriptRows])
      }));`,
        {
          imports: [preload.href],
          env: { ...process.env, OPENCLAW_TURN_TRACE: path.join(root, "trace.jsonl") },
        },
      );
      expect(JSON.parse(output)).toEqual({
        queries: 3,
        scans: artifacts
          ? [
              [1, 0],
              [0, 3],
              [1, 2],
            ]
          : [],
      });
    });
  },
);
