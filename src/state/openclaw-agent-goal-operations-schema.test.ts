import { expect, it } from "vitest";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";

it("keeps the retired goal operations table in the agent schema", () => {
  expect(OPENCLAW_AGENT_SCHEMA_SQL).toContain(
    "CREATE TABLE IF NOT EXISTS session_goal_operations (",
  );
});
