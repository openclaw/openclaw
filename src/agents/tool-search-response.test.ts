import { expect, it } from "vitest";
import { summarizeToolSearchResponse } from "./tool-search-response.test-support.js";

it("keeps the terminal tool metadata without consuming the response or exposing content", async () => {
  const output = [
    { type: "message", content: [{ text: "private reply" }] },
    { type: "function_call", name: "dispatch_action", arguments: "private input" },
  ];
  const event = { type: "response.completed", response: { model: "fixture-model", output } };
  const wire = "data: " + JSON.stringify(event) + "\n\n";
  const response = new Response(wire);
  expect(await summarizeToolSearchResponse(response)).toEqual({
    http: 200,
    model: "fixture-model",
    terminal: "response.completed",
    items: ["message", "function_call:dispatch_action"],
    truncated: false,
  });
  expect(await response.text()).toBe(wire);
});
