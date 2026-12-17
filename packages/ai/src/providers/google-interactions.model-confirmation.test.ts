import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "../types.js";
import { streamGoogleInteractions } from "./google-interactions.js";
import { makeProviderModel } from "./provider-model.test-support.js";

function makeInteractionsModel() {
  return makeProviderModel("google-interactions", "google", "gemini-3-flash-preview", {
    name: "Gemini 3 Flash",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoning: false,
  });
}

function mockSse(body: string) {
  vi.stubGlobal(
    "fetch",
    async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
  );
}

describe("Google Interactions model confirmation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const basicContext: Context = { messages: [{ role: "user", content: "Hello", timestamp: 0 }] };

  it.each([
    {
      name: "matching creation model with a model-less completion",
      created: { id: "int_1", model: "gemini-3-flash-preview" },
      completed: { id: "int_1" },
      expected: "gemini-3-flash-preview",
    },
    {
      name: "matching completion model",
      created: { id: "int_1" },
      completed: { id: "int_1", model: " gemini-3-flash-preview " },
      expected: "gemini-3-flash-preview",
    },
    {
      name: "different completion model without a creation event",
      completed: { id: "int_1", model: "gemini-other" },
      expected: "gemini-other",
    },
    {
      name: "same model on an ID-less creation and completion",
      created: { model: "gemini-3-flash-preview" },
      completed: { id: "", model: "gemini-3-flash-preview" },
      expected: "gemini-3-flash-preview",
    },
    {
      name: "different requested model consistently reported without IDs",
      created: { id: "", model: "gemini-other" },
      completed: { model: "gemini-other" },
      expected: "gemini-other",
    },
    {
      name: "conflicting ID-less model reports",
      created: { model: "gemini-3-flash-preview" },
      completed: { model: "gemini-other" },
    },
    {
      name: "creation alone supplies a model without IDs",
      created: { model: "gemini-3-flash-preview" },
      completed: {},
    },
    {
      name: "completion alone supplies a model without IDs",
      created: {},
      completed: { model: "gemini-3-flash-preview" },
    },
    {
      name: "ID-less completion without a creation event",
      completed: { model: "gemini-3-flash-preview" },
    },
    {
      name: "creation lacks an ID but completion has one",
      created: { model: "gemini-3-flash-preview" },
      completed: { id: "int_1", model: "gemini-3-flash-preview" },
    },
    {
      name: "malformed ID is not a missing ID",
      created: { id: 42, model: "gemini-3-flash-preview" },
      completed: { model: "gemini-3-flash-preview" },
    },
    {
      name: "duplicate ID-less creation",
      created: { model: "gemini-3-flash-preview" },
      duplicateCreated: { model: "gemini-3-flash-preview" },
      completed: { model: "gemini-3-flash-preview" },
    },
    {
      name: "duplicate ID-less completion",
      created: { model: "gemini-3-flash-preview" },
      completed: { model: "gemini-3-flash-preview" },
      duplicateCompleted: { model: "gemini-3-flash-preview" },
    },
    {
      name: "an unrelated creation competes with ID-less evidence",
      created: { model: "gemini-3-flash-preview" },
      duplicateCreated: { id: "int_other", model: "gemini-3-flash-preview" },
      completed: { model: "gemini-3-flash-preview" },
    },
    {
      name: "missing and blank model reports",
      created: { id: "int_1" },
      completed: { id: "int_1", model: " " },
    },
    {
      name: "conflicting model reports for the same interaction",
      created: { id: "int_1", model: "gemini-3-flash-preview" },
      completed: { id: "int_1", model: "gemini-other" },
    },
    {
      name: "creation model from an unrelated interaction",
      created: { id: "int_2", model: "gemini-3-flash-preview" },
      completed: { id: "int_1" },
    },
    {
      name: "completion model for an unrelated interaction",
      created: { id: "int_2", model: "gemini-other" },
      completed: { id: "int_1", model: "gemini-3-flash-preview" },
    },
    {
      name: "creation after completion does not confirm the terminal result",
      completed: { id: "int_1" },
      trailingCreated: { id: "int_1", model: "gemini-3-flash-preview" },
    },
    {
      name: "completion lacks an interaction ID",
      created: { id: "int_1", model: "gemini-3-flash-preview" },
      completed: { model: "gemini-3-flash-preview" },
    },
  ])(
    "preserves only provider-confirmed models: $name",
    async ({
      created,
      completed,
      duplicateCreated,
      duplicateCompleted,
      expected,
      trailingCreated,
    }) => {
      const events = [
        ...(created ? [{ event_type: "interaction.created", interaction: created }] : []),
        ...(duplicateCreated
          ? [{ event_type: "interaction.created", interaction: duplicateCreated }]
          : []),
        { event_type: "step.delta", delta: { type: "text", text: "reply" } },
        { event_type: "interaction.completed", interaction: { ...completed, status: "completed" } },
        ...(duplicateCompleted
          ? [
              {
                event_type: "interaction.completed",
                interaction: { ...duplicateCompleted, status: "completed" },
              },
            ]
          : []),
        ...(trailingCreated
          ? [{ event_type: "interaction.created", interaction: trailingCreated }]
          : []),
      ];
      mockSse(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""));
      const model = makeInteractionsModel();
      const result = await streamGoogleInteractions(model, basicContext, {
        apiKey: "fixture-plan-token",
        perUserQuota: true,
      }).result();

      expect(result).toMatchObject({
        model: model.id,
        stopReason: "stop",
        content: [{ type: "text", text: "reply" }],
      });
      if (expected === undefined) {
        expect(result).not.toHaveProperty("responseModel");
      } else {
        expect(result.responseModel).toBe(expected);
      }
    },
  );

  it.each([
    {
      name: "non-string completion model is not an omission",
      created: '{"id":"int_1","model":"gemini-3-flash-preview"}',
      completed: '{"id":"int_1","status":"completed","model":42}',
    },
    {
      name: "non-string creation model invalidates confirmation",
      created: '{"id":"int_1","model":null}',
      completed: '{"id":"int_1","status":"completed","model":"gemini-3-flash-preview"}',
    },
    {
      name: "unquoted unsafe integer IDs do not become identities",
      created: '{"id":9007199254740993,"model":"gemini-3-flash-preview"}',
      completed: '{"id":9007199254740993,"status":"completed"}',
    },
    {
      name: "matching unsafe integer models do not become model names",
      created: '{"model":9007199254740993}',
      completed: '{"status":"completed","model":9007199254740993}',
    },
    {
      name: "quoted numeric-looking IDs are legitimate strings",
      created: '{"id":"9007199254740993","model":"gemini-3-flash-preview"}',
      completed: '{"id":"9007199254740993","status":"completed"}',
      expected: "gemini-3-flash-preview",
    },
  ])("validates model confirmation wire types: $name", async ({ created, completed, expected }) => {
    const frame = (type: string, interaction: string) =>
      'data: {"event_type":' + JSON.stringify(type) + ',"interaction":' + interaction + "}\n\n";
    mockSse(
      frame("interaction.created", created) +
        'data: {"event_type":"step.delta","delta":{"type":"text","text":"reply"}}\n\n' +
        frame("interaction.completed", completed),
    );
    const result = await streamGoogleInteractions(makeInteractionsModel(), basicContext, {
      apiKey: "fixture-plan-token",
      perUserQuota: true,
    }).result();
    expect(result.stopReason).toBe("stop");
    if (expected) {
      expect(result.responseModel).toBe(expected);
    } else {
      expect(result).not.toHaveProperty("responseModel");
    }
  });

  it("still preserves unsafe integers in tool arguments", async () => {
    mockSse(
      'data: {"event_type":"step.start","step":{"type":"function_call","id":"call_1","name":"lookup","arguments":{"id":9007199254740993}}}\n\n' +
        'data: {"event_type":"interaction.completed","interaction":{"status":"completed"}}\n\n',
    );
    const result = await streamGoogleInteractions(makeInteractionsModel(), basicContext, {
      apiKey: "fixture-plan-token",
      perUserQuota: true,
    }).result();
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toContainEqual(
      expect.objectContaining({ type: "toolCall", arguments: { id: "9007199254740993" } }),
    );
  });
});
