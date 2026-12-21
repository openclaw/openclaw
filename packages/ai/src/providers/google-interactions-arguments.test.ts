import { afterEach, expect, it, vi } from "vitest";
import type { Context } from "../types.js";
import { streamSimpleGoogleInteractions } from "./google-interactions.js";
import { makeProviderModel } from "./provider-model.test-support.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  { stream: true, tools: "auto", enabled: true },
  { stream: true, tools: "api-key", enabled: false },
  { stream: false, tools: "auto", enabled: false },
  { stream: true, tools: "absent", enabled: false },
  { stream: true, tools: "none", enabled: false },
] as const)(
  "sets argument streaming to $enabled when requested=$stream with tools=$tools",
  async ({ stream, tools, enabled }) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            'data: {"event_type":"interaction.completed","interaction":{"status":"completed"}}\n\n',
            { headers: { "Content-Type": "text/event-stream" } },
          ),
      ),
    );
    const context: Context = {
      messages: [{ role: "user", content: "Hello", timestamp: 0 }],
      tools:
        tools === "absent"
          ? []
          : [{ name: "write", description: "Write a file", parameters: { type: "object" } }],
    };
    const options = {
      apiKey: "test-token",
      perUserQuota: tools !== "api-key",
      streamFunctionCallArguments: stream,
      ...(tools === "none" ? { toolChoice: "none" as const } : {}),
    };
    const model = makeProviderModel("google-interactions", "google", "gemini-helium", {
      name: "Gemini Helium",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      reasoning: true,
    });
    await streamSimpleGoogleInteractions(model, context, options).result();
    const raw = vi.mocked(globalThis.fetch).mock.calls[0]?.[1]?.body;
    if (typeof raw !== "string") {
      throw new Error("expected JSON body");
    }
    const body: unknown = JSON.parse(raw);
    const flag = "generation_config.stream_function_call_arguments";
    if (enabled) {
      expect(body).toHaveProperty(flag, true);
    } else {
      expect(body).not.toHaveProperty(flag);
    }
  },
);
