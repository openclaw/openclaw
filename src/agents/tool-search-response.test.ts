import { expect, it } from "vitest";
import { summarizeToolSearchResponse } from "./tool-search-response.test-support.js";

it("reports terminal metadata before EOF without consuming the caller's stream or logging content", async () => {
  const output = [
    { type: "message", content: [{ text: "private reply" }] },
    { type: "function_call", name: "dispatch_action", arguments: "private input" },
    { type: "function_call", name: "sensitive_model_supplied_name" },
  ];
  const envelope = {
    model: "private-model",
    output,
    error: { code: "server_error", message: "private error" },
  };
  const wire =
    'data: {"type":"response.failed",\r\ndata: "response":' +
    JSON.stringify(envelope) +
    "}\r\n\r\n";
  let close!: () => void;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(wire));
        close = () => controller.close();
      },
    }),
  );
  try {
    expect(await summarizeToolSearchResponse(response, ["dispatch_action"])).toEqual({
      http: 200,
      model: "other",
      terminal: "response.failed",
      errorCode: "server_error",
      items: ["message", "function_call:dispatch_action", "function_call:unknown"],
      partial: false,
    });
  } finally {
    close();
  }
  expect(await response.text()).toBe(wire);
});

it.each(["http", "stream", "terminal"] as const)(
  "redacts an unlisted %s error code from the failure summary",
  async (source) => {
    const error = { code: "private_fixture_phrase" };
    const event =
      source === "stream"
        ? { type: "error", ...error }
        : { type: "response.failed", response: { error } };
    const response =
      source === "http"
        ? Response.json({ error }, { status: 400 })
        : new Response("data: " + JSON.stringify(event) + "\n\n");
    const summary = await summarizeToolSearchResponse(response, []);
    expect(summary.errorCode).toBe("unknown");
    expect(JSON.stringify(summary)).not.toContain(error.code);
  },
);
