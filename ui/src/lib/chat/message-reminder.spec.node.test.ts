// @vitest-environment node
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { CronAddParamsSchema } from "../../../../packages/gateway-protocol/src/schema/cron.js";
import { buildReminderJobSpec } from "./message-reminder.ts";

const NOW = new Date("2026-12-10T14:30:00.000Z");

describe("reminder job spec against the gateway contract", () => {
  it("passes cron.add validation as written", () => {
    const spec = buildReminderJobSpec({
      sessionKey: "agent:main:chat-42",
      messageText: "Remember the vendor call",
      note: "ask about pricing",
      dueAt: NOW.getTime() + 10 * 60_000,
      agentId: "main",
    });
    const check = Value.Check(CronAddParamsSchema, spec);
    expect(check).toBe(true);
  });

  it("passes validation when the agent is unknown", () => {
    const spec = buildReminderJobSpec({
      sessionKey: "agent:main:chat-42",
      messageText: "Remember the vendor call",
      dueAt: NOW.getTime() + 60_000,
    });
    expect(Value.Check(CronAddParamsSchema, spec)).toBe(true);
  });
});
