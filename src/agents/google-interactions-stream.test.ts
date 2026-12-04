import type { Model } from "@openclaw/ai/types";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { configureAiTransportHost } from "../../packages/ai/src/host.js";
import { buildGoogleInteractionsParams } from "../../packages/ai/src/providers/google-interactions-request.js";
import { streamSimpleGoogleInteractions } from "../../packages/ai/src/providers/google-interactions.js";
import { createAssistantOutput } from "../../packages/ai/src/transports/assistant-output.js";
import {
  attachSteeringRuntimeContext,
  buildRuntimeContextCustomMessage,
  materializeSteeringRuntimeContext,
} from "./embedded-agent-runner/run/runtime-context-prompt.js";
import { classifyFailoverSignalCore } from "./failover/classify-core.js";
import { shouldRetryFailoverSignal } from "./failover/retry-evidence.js";
import type { AgentMessage } from "./runtime/index.js";
import { convertToLlm } from "./sessions/messages.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

describe("Google Interactions stream recovery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    configureAiTransportHost({});
  });

  it("projects retained session context before its user on the wire and replays it through tools", async () => {
    const model: Model<"google-interactions"> = makeProviderModelFixture({
      id: "gemini-4-neon",
      api: "google-interactions",
      provider: "google",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    });
    const requests: unknown[] = [];
    const requestSchema = z.object({ input: z.array(z.record(z.string(), z.unknown())) });
    configureAiTransportHost({});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (typeof init?.body !== "string") {
          throw new Error("Expected a serialized Interactions request");
        }
        requests.push(JSON.parse(init.body));
        const step =
          requests.length === 1
            ? {
                event_type: "step.start",
                step: { type: "function_call", id: "call_fact", name: "read_fact", arguments: {} },
              }
            : { event_type: "step.delta", delta: { type: "text", text: "done" } };
        const terminal = {
          event_type: "interaction.completed",
          interaction: { status: requests.length === 1 ? "requires_action" : "completed" },
        };
        return new Response(
          `data: ${JSON.stringify(step)}\n\ndata: {"event_type":"step.stop"}\n\ndata: ${JSON.stringify(terminal)}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const transcript: AgentMessage[] = [
      { role: "user", content: "Read project status.", timestamp: 1 },
      expectDefined(
        buildRuntimeContextCustomMessage("The current project is amber."),
        "first context",
      ),
    ];
    const nativeOptions = { apiKey: "synthetic-key", supportsSystemInput: true };
    const send = () =>
      streamSimpleGoogleInteractions(
        model,
        { messages: convertToLlm(transcript) },
        nativeOptions,
      ).result();
    const firstReply = await send();
    expect(firstReply.stopReason).toBe("toolUse");
    const first = requestSchema.parse(requests.at(-1));
    expect(first.input).toEqual([
      {
        type: "system_input",
        content: [{ type: "text", text: expect.stringContaining("The current project is amber.") }],
      },
      { type: "user_input", content: [{ type: "text", text: "Read project status." }] },
    ]);
    transcript.push(firstReply, {
      role: "toolResult",
      toolCallId: "call_fact",
      toolName: "read_fact",
      content: [{ type: "text", text: "Project ready." }],
      isError: false,
      timestamp: 2,
    });
    const continuationReply = await send();
    expect(continuationReply.stopReason).toBe("stop");
    const continuation = requestSchema.parse(requests.at(-1));
    expect(JSON.stringify(continuation.input.slice(0, first.input.length))).toBe(
      JSON.stringify(first.input),
    );
    expect(continuation.input.at(-1)?.type).toBe("function_result");
    transcript.push(
      continuationReply,
      { role: "user", content: "Which project now?", timestamp: 3 },
      expectDefined(
        buildRuntimeContextCustomMessage("The current project is cobalt, not amber."),
        "next context",
      ),
    );
    await send();
    const next = requestSchema.parse(requests.at(-1));
    expect(JSON.stringify(next.input.slice(0, continuation.input.length))).toBe(
      JSON.stringify(continuation.input),
    );
    expect(next.input.slice(-2)).toEqual([
      {
        type: "system_input",
        content: [
          {
            type: "text",
            text: expect.stringContaining("The current project is cobalt, not amber."),
          },
        ],
      },
      { type: "user_input", content: [{ type: "text", text: "Which project now?" }] },
    ]);
  });

  it.each(["queued", "batched"] as const)(
    "keeps %s steering context with its owning user through session conversion and replay",
    (mode) => {
      const model: Model<"google-interactions"> = makeProviderModelFixture({
        id: "gemini-4-neon",
        api: "google-interactions",
        provider: "google",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      });
      const transcript: AgentMessage[] = [
        { role: "user", content: "Read project status.", timestamp: 1 },
        expectDefined(buildRuntimeContextCustomMessage("The project is amber."), "initial context"),
        {
          ...createAssistantOutput(model),
          content: [{ type: "toolCall", id: "call_fact", name: "read_fact", arguments: {} }],
          stopReason: "toolUse",
        },
        {
          role: "toolResult",
          toolCallId: "call_fact",
          toolName: "read_fact",
          content: [{ type: "text", text: "Project ready." }],
          isError: false,
          timestamp: 2,
        },
      ];
      const project = () =>
        buildGoogleInteractionsParams(
          model,
          { messages: convertToLlm(transcript) },
          { supportsSystemInput: true },
        ).input;
      const before = project();
      const steeringUser: AgentMessage = {
        role: "user",
        content: "Which project now?",
        timestamp: 3,
      };
      attachSteeringRuntimeContext(steeringUser, { text: "The project is cobalt, not amber." });
      const pending: AgentMessage[] =
        mode === "batched"
          ? [{ role: "user", content: "Keep the status brief.", timestamp: 3 }, steeringUser]
          : [steeringUser];
      transcript.push(...materializeSteeringRuntimeContext(pending));
      const durableBytes = JSON.stringify(transcript);
      const steered = project();
      expect(steered.slice(-2)).toEqual([
        {
          type: "system_input",
          content: [
            { type: "text", text: expect.stringContaining("The project is cobalt, not amber.") },
          ],
        },
        { type: "user_input", content: [{ type: "text", text: "Which project now?" }] },
      ]);
      if (mode === "batched") {
        expect(steered.at(-3)).toEqual({
          type: "user_input",
          content: [{ type: "text", text: "Keep the status brief." }],
        });
      }
      expect(JSON.stringify(steered.slice(0, before.length))).toBe(JSON.stringify(before));
      expect(JSON.stringify(transcript)).toBe(durableBytes);
      transcript.push(
        { ...createAssistantOutput(model), content: [{ type: "text", text: "cobalt" }] },
        { role: "user", content: "And now?", timestamp: 4 },
        expectDefined(buildRuntimeContextCustomMessage("The project is jade."), "later context"),
      );
      expect(JSON.stringify(project().slice(0, steered.length))).toBe(JSON.stringify(steered));
    },
  );

  it("keeps a normal turn's system-input prefix when a failed assistant is filtered on retry", () => {
    const model: Model<"google-interactions"> = makeProviderModelFixture({
      id: "gemini-4-neon",
      api: "google-interactions",
      provider: "google",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    });
    const transcript: AgentMessage[] = [
      { role: "user", content: "Which project?", timestamp: 1 },
      expectDefined(buildRuntimeContextCustomMessage("The project is amber."), "initial context"),
    ];
    const project = () =>
      buildGoogleInteractionsParams(
        model,
        { messages: convertToLlm(transcript) },
        { supportsSystemInput: true },
      ).input;
    const first = project();
    transcript.push(
      { ...createAssistantOutput(model), stopReason: "error", content: [] },
      { role: "user", content: "Try again.", timestamp: 2 },
      expectDefined(buildRuntimeContextCustomMessage("The project is cobalt."), "retry context"),
    );
    const retried = project();
    expect(JSON.stringify(retried.slice(0, first.length))).toBe(JSON.stringify(first));
    expect(retried.slice(-2)).toEqual([
      {
        type: "system_input",
        content: [{ type: "text", text: expect.stringContaining("The project is cobalt.") }],
      },
      { type: "user_input", content: [{ type: "text", text: "Try again." }] },
    ]);
  });

  it.each(["EOF", "[DONE]"])(
    "keeps partial replies retryable after %s without completion",
    async (ending) => {
      const model: Model<"google-interactions"> = makeProviderModelFixture({
        id: "gemini-3-flash-preview",
        name: "Gemini 3 Flash",
        api: "google-interactions",
        provider: "google",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        contextWindow: 128_000,
        maxTokens: 8_192,
      });
      const payload =
        'data: {"event_type":"step.delta","delta":{"type":"text","text":"Partial reply"}}\n\n' +
        (ending === "[DONE]" ? "data: [DONE]\n\n" : "");
      configureAiTransportHost({});
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(payload, {
              headers: { "Content-Type": "text/event-stream" },
            }),
        ),
      );

      const result = await streamSimpleGoogleInteractions(
        model,
        {
          messages: [{ role: "user", content: "Hello", timestamp: 0 }],
        },
        { apiKey: "test-key" },
      ).result();

      expect(result.stopReason).toBe("error");
      expect(result.content).toEqual([{ type: "text", text: "Partial reply" }]);
      const signal = {
        provider: result.provider,
        message: result.errorMessage,
        code: result.errorCode,
        errorType: result.errorType,
      };
      const classification = classifyFailoverSignalCore(signal);
      expect({
        classification,
        retryable: shouldRetryFailoverSignal({ classification, signal }),
      }).toEqual({
        classification: { kind: "reason", reason: "timeout" },
        retryable: true,
      });
      expect(result).toMatchObject({
        errorCode: "STREAM_INCOMPLETE",
        errorType: "google_incomplete_stream",
      });
    },
  );
});
