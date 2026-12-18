import { expect, it } from "vitest";
import { projectChatDisplayMessages } from "./chat-display-projection.core.js";

it.each([
  { state: "available", report: { state: "available" } },
  { state: "unavailable", report: { state: "unavailable" } },
  { state: "invalid", report: undefined },
])("projects only the public usage and cache completeness states: $state", ({ state, report }) => {
  expect(
    projectChatDisplayMessages([
      {
        role: "assistant",
        content: [{ type: "text", text: "Partial answer" }],
        usage: {
          input: 0,
          totalTokens: 0,
          usageReport: { state, internal: "private provider metadata" },
          cacheTelemetry: { state, internal: "private provider metadata" },
          cost: { total: 0, usageReport: { state } },
        },
      },
    ]),
  ).toEqual([
    {
      role: "assistant",
      content: [{ type: "text", text: "Partial answer" }],
      usage: {
        input: 0,
        totalTokens: 0,
        ...(report ? { usageReport: report, cacheTelemetry: report } : {}),
        cost: { total: 0 },
      },
    },
  ]);
});

it("keeps mixed cache coverage in public chat history", () => {
  const usage = {
    input: 50,
    cacheRead: 90,
    cacheWrite: 60,
    cacheTelemetry: { state: "unavailable" },
    cacheUnmeasuredInput: 100,
  };
  expect(
    projectChatDisplayMessages([
      { role: "assistant", content: [{ type: "text", text: "Done" }], usage },
    ]),
  ).toMatchObject([{ usage }]);
});
