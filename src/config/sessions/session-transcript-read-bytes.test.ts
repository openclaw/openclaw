import { afterEach, beforeEach, expect, it } from "vitest";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  persistHistory,
  useHistoryEventScope,
} from "./session-accessor.sqlite-history.test-support.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import {
  transcriptEventHeaderReadBytesSql,
  transcriptEventReadBytesSql,
} from "./session-transcript-read-bytes.js";
import { transcriptMessage } from "./transcript-message.test-support.js";

const scope = useHistoryEventScope();
beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(clearRuntimeConfigSnapshot);

it("keeps the shared byte expression text and returns the same sizes from both forms", async () => {
  await persistHistory(scope, [
    transcriptMessage("seed", null, { role: "user", content: "seed" }),
    transcriptMessage("reply", "seed", { role: "assistant", content: "x".repeat(8_000) }),
  ]);
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
  const compiled = getSessionKysely(database.db)
    .selectFrom("transcript_events")
    .select([
      "seq",
      transcriptEventReadBytesSql().as("shared"),
      transcriptEventHeaderReadBytesSql().as("header"),
    ])
    .where("session_id", "=", scope.sessionId)
    .orderBy("seq")
    .compile();
  expect(compiled.sql).toContain(
    'coalesce("transcript_events"."event_utf8_bytes", octet_length("transcript_events"."event_json")) as "shared"',
  );
  const rows = database.db.prepare(compiled.sql).all(...(compiled.parameters as [string]));
  expect(rows.length).toBeGreaterThanOrEqual(2);
  for (const row of rows) {
    expect(row.header).toBe(row.shared);
  }
});
