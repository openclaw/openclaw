import { expect, it } from "vitest";
import { createStandingIntentExecutor } from "./standing-intents-tool.js";

it("refuses to create a standing intent in a private session", async () => {
  const execute = createStandingIntentExecutor({
    agentId: "main",
    provider: "qa-channel",
    senderId: "owner-1",
    privateSession: true,
  });
  const result = await execute("private-intent", {
    action: "create",
    description: "Review the release.",
    triggerKeywords: ["release"],
  });
  expect(result.details).toEqual({
    status: "blocked",
    message: "Memory saving is off in this private session (/private off)",
  });
});
