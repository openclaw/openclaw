import type { Model } from "@openclaw/ai/types";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { createCompactionSummaryMessage } from "../../packages/agent-core/src/harness/messages.js";
import { createAssistantOutput } from "../../packages/ai/src/transports/assistant-output.js";
import {
  attachSteeringRuntimeContext,
  buildRuntimeContextCustomMessage,
  materializeSteeringRuntimeContext,
} from "./embedded-agent-runner/run/runtime-context-prompt.js";
import type { AgentMessage } from "./runtime/index.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

export function makeGoogleInteractionsByteFixtures() {
  const model: Model<"google-interactions"> = makeProviderModelFixture({
    id: "gemini-4-neon",
    api: "google-interactions",
    provider: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  });
  const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1000 });
  const history = (): AgentMessage[] => [
    user("Earlier question."),
    {
      ...createAssistantOutput(model),
      content: [{ type: "text", text: "Earlier answer." }],
      timestamp: 2000,
    },
  ];
  const context = () =>
    expectDefined(
      buildRuntimeContextCustomMessage("The current project is cobalt."),
      "turn context",
    );
  const steering = (count: number) =>
    materializeSteeringRuntimeContext(
      Array.from({ length: count }, (_, index) => {
        const message = user(`Queued request ${index + 1}. Keep  spaces and Unicode café λ.`);
        attachSteeringRuntimeContext(message, {
          text: `Runtime fact for queued request ${index + 1}.`,
        });
        return message;
      }),
    );
  const fallback: Array<{ name: string; messages: AgentMessage[] }> = [
    { name: "batched steering of two", messages: [...history(), ...steering(2)] },
    { name: "batched steering of three", messages: [...history(), ...steering(3)] },
    {
      name: "batched steering with a contextless first input",
      messages: [...history(), user("Contextless queued request."), ...steering(1)],
    },
    {
      name: "steering after a tool result",
      messages: [
        ...history(),
        {
          ...createAssistantOutput(model),
          content: [{ type: "toolCall", id: "call_fact", name: "read_fact", arguments: {} }],
          stopReason: "toolUse",
          timestamp: 3000,
        },
        {
          role: "toolResult",
          toolCallId: "call_fact",
          toolName: "read_fact",
          content: [{ type: "text", text: "Fact read." }],
          isError: false,
          timestamp: 4000,
        },
        ...steering(1),
      ],
    },
    {
      name: "first turn after compaction",
      messages: [
        createCompactionSummaryMessage(
          "The earlier conversation is summarized here.",
          10000,
          "2026-01-01T00:00:00.000Z",
        ),
        user("Continue after compaction."),
        context(),
      ],
    },
    { name: "session first turn", messages: [user("First request."), context()] },
  ];
  return {
    model,
    fallback,
    positive: [...history(), user("Which project is current?"), context()],
    positiveSteering: [...history(), ...steering(1)],
  };
}
